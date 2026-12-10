import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  isValidModelSelector,
  type AdapterId,
  type AdapterModelOption,
  type GetAdapterModelsResponse,
  type KnownAdapterId,
} from '@24hours/shared';
import { execFileCapture } from './execUtil.js';

type ModelList = Pick<GetAdapterModelsResponse, 'models' | 'source' | 'warning' | 'fallbackReason'>;

interface ModelCatalog {
  presets: readonly [id: string, label: string][];
  discover?: () => Promise<AdapterModelOption[]>;
  query?: {
    command: string;
    args: string[];
    parse: (stdout: string) => AdapterModelOption[];
  };
}

const catalogs: Record<KnownAdapterId, ModelCatalog> = {
  claude: {
    presets: [['sonnet', 'Claude Sonnet'], ['opus', 'Claude Opus'], ['haiku', 'Claude Haiku']],
    discover: discoverClaudeModels,
  },
  codex: {
    presets: [['gpt-5-codex', 'GPT-5 Codex'], ['gpt-5', 'GPT-5']],
    discover: discoverCodexModels,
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
    query: { command: 'pi', args: ['--list-models'], parse: parsePiModels },
  },
  gemini: {
    presets: [['gemini-2.5-pro', 'Gemini 2.5 Pro'], ['gemini-2.5-flash', 'Gemini 2.5 Flash']],
    discover: discoverGeminiModels,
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function modelOption(id: unknown, label?: unknown, provider?: unknown): AdapterModelOption | undefined {
  if (!isValidModelSelector(id)) return;
  const option: AdapterModelOption = { id, label: printableLabel(label) ? label : id, source: 'cli' };
  const slash = id.indexOf('/');
  if (printableLabel(provider) && !provider.startsWith('-')) option.provider = provider;
  else if (slash > 0) option.provider = id.slice(0, slash);
  return option;
}

async function readConfigFile(
  path: string,
  parse: (text: string) => unknown = JSON.parse,
): Promise<{ value?: unknown; failed: boolean }> {
  try {
    return { value: parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')), failed: false };
  } catch (error) {
    return { failed: (error as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

function parseCodexModels(value: unknown, configuredModel: unknown): AdapterModelOption[] {
  const rows = Array.isArray(value) ? value : asRecord(value)?.models;
  if (!Array.isArray(rows)) return [];
  const models = new Map<string, AdapterModelOption>();
  const visible = new Set<string>();
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const option = modelOption(row.slug, row.display_name, row.provider);
    if (!option) continue;
    if (row.visibility !== 'hide') visible.add(option.id);
    if (models.has(option.id)) continue;
    if (Array.isArray(row.supported_reasoning_levels)) {
      const levels = [...new Set(row.supported_reasoning_levels
        .map((level: unknown) => typeof level === 'string' ? level : asRecord(level)?.effort)
        .filter(isValidModelSelector))];
      if (levels.length) option.thinkingLevels = levels;
    }
    models.set(option.id, option);
  }
  const options = [...models.values()];
  return visible.size ? options.filter((option) => visible.has(option.id) || option.id === configuredModel) : options;
}

async function discoverCodexModels(): Promise<AdapterModelOption[]> {
  const configDir = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const configFile = await readConfigFile(join(configDir, 'config.toml'), parseToml);
  const config = asRecord(configFile.value);
  let failed = configFile.failed;
  let models: AdapterModelOption[] = [];
  const catalogPath = config?.model_catalog_json;
  if (typeof catalogPath === 'string' && catalogPath.trim()) {
    const path = /^~[\\/]/.test(catalogPath) ? join(homedir(), catalogPath.slice(2)) : resolve(configDir, catalogPath);
    const catalog = await readConfigFile(path);
    models = parseCodexModels(catalog.value, config?.model);
    failed ||= !models.length;
  }
  if (!models.length) {
    const cache = await readConfigFile(join(configDir, 'models_cache.json'));
    models = parseCodexModels(cache.value, config?.model);
    failed ||= cache.failed;
  }
  const configured = modelOption(config?.model);
  if (configured && !models.some((option) => option.id === configured.id)) models.push(configured);
  if (!models.length && failed) throw new Error('Could not read Codex model configuration.');
  return models;
}

function addConfiguredModel(models: Map<string, AdapterModelOption>, id: unknown): void {
  if (!isValidModelSelector(id) || models.has(id)) return;
  models.set(id, modelOption(id)!);
}

function addClaudeEnvModels(models: Map<string, AdapterModelOption>, env: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key === 'ANTHROPIC_MODEL' || key === 'ANTHROPIC_DEFAULT_MODEL' || key === 'ANTHROPIC_SMALL_FAST_MODEL' ||
        key === 'CLAUDE_CODE_SUBAGENT_MODEL' || /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL$/.test(key)) {
      addConfiguredModel(models, value);
    }
  }
  const capabilities = env.CLAUDE_CODE_MODEL_CAPABILITIES;
  if (typeof capabilities === 'string') {
    // Named capability entries use model=capability,capability;model=.... Ignore global and wildcard entries.
    for (const entry of capabilities.split(';')) {
      const separator = entry.indexOf('=');
      if (separator <= 0) continue;
      const id = entry.slice(0, separator).trim();
      if (!id.includes('*')) addConfiguredModel(models, id);
    }
  }
}

async function fetchClaudeModels(baseUrl: string, apiKey: string, authToken: string): Promise<AdapterModelOption[]> {
  const url = new URL(baseUrl || 'https://api.anthropic.com');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid Claude model endpoint.');
  }
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = prefix.endsWith('/v1/models') ? prefix : `${prefix}${prefix.endsWith('/v1') ? '/models' : '/v1/models'}`;
  url.hash = '';
  const headers: Record<string, string> = { Accept: 'application/json', 'anthropic-version': '2023-06-01' };
  if (apiKey) headers['x-api-key'] = apiKey;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(4_000), redirect: 'error' });
  if (!response.ok) throw new Error('Claude model request failed.');
  const data = asRecord(await response.json())?.data;
  if (!Array.isArray(data)) throw new Error('Invalid Claude model list.');
  const models: AdapterModelOption[] = [];
  for (const raw of data) {
    const row = asRecord(raw);
    if (!row) continue;
    const option = modelOption(row.id, row.display_name ?? row.name, row.provider ?? row.owned_by);
    if (option) models.push(option);
  }
  return models;
}

async function discoverClaudeModels(): Promise<AdapterModelOption[]> {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const files = await Promise.all(['settings.json', 'settings.local.json'].map((name) => readConfigFile(join(configDir, name))));
  const models = new Map<string, AdapterModelOption>();
  const envSources: Record<string, unknown>[] = [process.env];
  let failed = files.some((file) => file.failed);
  addClaudeEnvModels(models, process.env);
  for (const file of files) {
    const config = asRecord(file.value);
    if (!config) continue;
    addConfiguredModel(models, config.model);
    if (Array.isArray(config.availableModels)) {
      for (const id of config.availableModels) addConfiguredModel(models, id);
    }
    const env = asRecord(config.env);
    if (env) {
      addClaudeEnvModels(models, env);
      // Claude applies user and local settings env entries over its inherited environment.
      envSources.push(env);
    }
  }
  const envString = (key: string) => {
    for (let index = envSources.length - 1; index >= 0; index -= 1) {
      const value = envSources[index][key];
      if (typeof value === 'string') return value.trim();
    }
    return '';
  };
  const baseUrl = envString('ANTHROPIC_BASE_URL');
  const apiKey = envString('ANTHROPIC_API_KEY');
  if (baseUrl || apiKey) {
    try {
      for (const option of await fetchClaudeModels(baseUrl, apiKey, envString('ANTHROPIC_AUTH_TOKEN'))) {
        models.set(option.id, option);
      }
    } catch {
      // Keep models read from local configuration even when the configured service cannot list them.
      failed = true;
    }
  }
  if (!models.size && failed) throw new Error('Could not read Claude models.');
  return [...models.values()];
}

async function discoverGeminiModels(): Promise<AdapterModelOption[]> {
  const home = process.env.GEMINI_CLI_HOME?.trim() || homedir();
  const file = await readConfigFile(join(home, '.gemini', 'settings.json'));
  const models = new Map<string, AdapterModelOption>();
  const model = asRecord(file.value)?.model;
  addConfiguredModel(models, typeof model === 'string' ? model : asRecord(model)?.name);
  addConfiguredModel(models, process.env.GEMINI_MODEL);
  if (!models.size && file.failed) throw new Error('Could not read Gemini model configuration.');
  return [...models.values()];
}

function parsePiModels(stdout: string): AdapterModelOption[] {
  const models = new Map<string, AdapterModelOption>();
  const tokenCount = /^\d+(?:\.\d+)?[KM]?$/i;
  for (const line of stdout.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/u);
    if (columns.length !== 6) continue;
    const [provider, model, context, maxOutput, thinking, images] = columns;
    if (!isValidModelSelector(provider) || provider.includes('/') || !isValidModelSelector(model) ||
        model.startsWith('/') || model.endsWith('/') || model.includes('//') ||
        !tokenCount.test(context) || !tokenCount.test(maxOutput) ||
        !/^(?:yes|no)$/.test(thinking) || !/^(?:yes|no)$/.test(images)) continue;
    const id = `${provider}/${model}`;
    if (!models.has(id)) models.set(id, { id, label: model, provider, source: 'cli' });
  }
  return [...models.values()];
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
  buildCommandEnv: (executable: string) => NodeJS.ProcessEnv,
): Promise<ModelList> {
  if (!catalog.presets.length) return { models: [], source: 'none' };
  const fallback = (fallbackReason: NonNullable<ModelList['fallbackReason']>, warning: string): ModelList => ({
    models: catalog.presets.map(([id, label]) => ({ id, label, source: 'fallback' })),
    source: 'fallback',
    fallbackReason,
    warning,
  });

  const { query, discover } = catalog;
  if (discover) {
    try {
      const models = await discover();
      return models.length ? { models, source: 'cli' } : fallback('not_found', 'No configured models were found.');
    } catch {
      return fallback('failed', 'Could not read the configured model list.');
    }
  }
  if (!query) return fallback('unsupported', 'Model discovery is unavailable for this adapter.');
  try {
    const executable = resolveCommand(query.command);
    if (!executable) return fallback('not_found', `The ${query.command} executable was not found.`);
    if (/\.(?:cmd|bat|ps1)$/i.test(executable)) {
      return fallback('unsupported', `Model discovery requires a directly executable ${query.command} binary.`);
    }
    const { stdout, exitCode } = await execFileCapture(executable, query.args, {
      env: buildCommandEnv(executable),
      timeoutMs: 12_000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    if (exitCode !== 0) return fallback('failed', `${query.command} model discovery failed or timed out.`);
    const models = query.parse(stdout);
    if (!models.length) return fallback('failed', `${query.command} returned no selectable models.`);
    return { models, source: 'cli' };
  } catch {
    return fallback('failed', `Could not read the model list from ${query.command}.`);
  }
}
