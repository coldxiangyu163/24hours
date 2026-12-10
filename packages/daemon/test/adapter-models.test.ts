import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as os from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_MODELS_FALLBACK_TTL_MS, ADAPTER_MODELS_TTL_MS, API_ROUTES, isValidModelSelector, type GetAdapterModelsResponse } from '@24hours/shared';
import * as execUtil from '../src/execUtil.js';
import { buildModelDiscoveryEnv, CliScanner } from '../src/scanner.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

const capture = execUtil.execFileCapture;
const success = (stdout: string): execUtil.ExecFileCaptureResult => ({ stdout, stderr: '', exitCode: 0 });
const fakeBinary = (name: string) => join(tmpdir(), '24hours model fixtures', `${name}.exe`);

function scannerFixture() {
  const scanner = new CliScanner();
  const resolve = vi.spyOn(scanner, 'resolveCommand').mockImplementation(fakeBinary);
  const run = vi.spyOn(execUtil, 'execFileCapture').mockResolvedValue(success(''));
  return { scanner, resolve, run };
}

const configFixtures: string[] = [];

function configFixture() {
  const root = mkdtempSync(join(tmpdir(), '24h-model-config-'));
  configFixtures.push(root);
  const codex = join(root, 'codex-config');
  const claude = join(root, 'claude-config');
  const gemini = join(root, 'gemini-home');
  for (const path of [codex, claude, join(gemini, '.gemini')]) mkdirSync(path, { recursive: true });
  for (const key of Object.keys(process.env)) {
    if (/^(?:ANTHROPIC_|CLAUDE_CODE_(?:MODEL_CAPABILITIES|SUBAGENT_MODEL)$|GEMINI_MODEL$)/i.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('CODEX_HOME', codex);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('GEMINI_CLI_HOME', gemini);
  const fetchModels = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected model API request'));
  return { root, codex, claude, gemini, fetchModels };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(os.homedir).mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const path of configFixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('adapter model discovery', () => {
  it('reads OMP chat selectors, display metadata and distinct thinking levels in native order', async () => {
    const { scanner, resolve, run } = scannerFixture();
    const id = 'my-provider/模型.v2:latest';
    const invalid = ['', '--model', ' id', 'x y', 'x\ty', 'x\r', 'x\u00a0y', 'x\u200by', 'x\u001b[0m', null, 42];
    run.mockResolvedValue(success(JSON.stringify({ models: [
      null, 'noise', { kind: 'image', selector: 'image/only' }, { selector: 'missing/kind' },
      { kind: 'chat', id: 'display-id-is-not-a-selector' },
      ...invalid.map((selector) => ({ kind: 'chat', selector })),
      { kind: 'chat', selector: id, name: '通用 模型', provider: 'my-provider',
        thinking: ['high', 'low', 'high', '', '-q', 'a b', '\u2066', null, 'xhigh'] },
      { kind: 'chat', selector: id, name: 'duplicate' },
      { kind: 'chat', selector: 'other/+fast', name: 'bad\u0007label', provider: 'bad\nprovider', thinking: [false] },
    ] })));

    const result = await scanner.listModels('omp');
    expect(resolve).toHaveBeenCalledWith('omp');
    const [file, args, options] = run.mock.calls[0];
    expect([file, args]).toEqual([fakeBinary('omp'), ['models', 'ls', '--json']]);
    expect(options?.timeoutMs).toBe(12_000);
    expect(options?.killSignal).toBe('SIGKILL');
    expect(options?.maxBuffer).toBe(8 * 1024 * 1024);
    expect(result).toEqual({
      adapterId: 'omp', source: 'cli', checkedAt: new Date(result.checkedAt).toISOString(), cached: false,
      models: [
        { id, label: '通用 模型', provider: 'my-provider', thinkingLevels: ['high', 'low', 'xhigh'], source: 'cli' },
        { id: 'other/+fast', label: 'other/+fast', source: 'cli' },
      ],
    });
  });

  it('accepts only two printable agy TSV fields and retains individual effort selectors', async () => {
    const { scanner, run } = scannerFixture();
    run.mockResolvedValue(success([
      'Checking for updates...', 'Available models:', 'ID\tName', 'Model ID\tModel Name', 'tabless-noise',
      '--extra\tFlag', ' leading\tWhitespace', 'trailing \tWhitespace', 'line\u0000break\tInvalid',
      'invisible\u202eid\tHidden', 'extra-column\tName\tExtra', 'empty\t   ', 'control\tANSI\u001b[0m',
      'gemini-3-pro-low\tGemini 3 Pro (Low)', 'gemini-3-pro-high\t双语 模型 (High)',
      'gemini-3-pro-low\tDuplicate label', 'gemini-3-pro\tGemini 3 Pro', '',
    ].join('\r\n')));

    const result = await scanner.listModels('agy');
    expect(run).toHaveBeenCalledWith(fakeBinary('agy'), ['models'], expect.any(Object));
    expect(result.models).toEqual([
      { id: 'gemini-3-pro-low', label: 'Gemini 3 Pro (Low)', source: 'cli' },
      { id: 'gemini-3-pro-high', label: '双语 模型 (High)', source: 'cli' },
      { id: 'gemini-3-pro', label: 'Gemini 3 Pro', source: 'cli' },
    ]);
  });

  it('reads complete OpenCode provider/model lines including nested model IDs', async () => {
    const { scanner, run } = scannerFixture();
    run.mockResolvedValue(success([
      'Available models:', 'header', '/no-provider', 'no-model/', 'https://example.test/a', 'provider//missing',
      'broken/model/', 'two/models extra', '-flag/id', ' ansi/id', 'ansi/\u001b[32mid',
      'openai/gpt-5', 'openrouter/anthropic/claude:free', 'openai/gpt-5', '',
    ].join('\n')));

    const result = await scanner.listModels('opencode');
    expect(run).toHaveBeenCalledWith(fakeBinary('opencode'), ['models'], expect.any(Object));
    expect(result.models).toEqual([
      { id: 'openai/gpt-5', label: 'openai/gpt-5', provider: 'openai', source: 'cli' },
      { id: 'openrouter/anthropic/claude:free', label: 'openrouter/anthropic/claude:free', provider: 'openrouter', source: 'cli' },
    ]);
  });

  it('reads the Pi model table with provider-qualified selectors and ignores stderr warnings', async () => {
    const { scanner, resolve, run } = scannerFixture();
    run.mockResolvedValue({
      stdout: [
        'provider   model                     context  max-out  thinking  images',
        'anthropic  claude-sonnet-4-6         200K     64K      yes       yes',
        'openrouter anthropic/claude:free     1.2M     8K       no        no',
        'anthropic  claude-sonnet-4-6         200K     64K      yes       yes',
        '-flag      invalid                   100      10       no        no',
        'openai     invalid/                  100      10       no        no',
        'Extension warning: model not available here',
      ].join('\r\n'),
      stderr: 'warning  stderr-only  200K  64K  yes  yes', exitCode: 0,
    });
    expect(await scanner.listModels('pi')).toMatchObject({ source: 'cli', models: [
      { id: 'anthropic/claude-sonnet-4-6', label: 'claude-sonnet-4-6', provider: 'anthropic', source: 'cli' },
      { id: 'openrouter/anthropic/claude:free', label: 'anthropic/claude:free', provider: 'openrouter', source: 'cli' },
    ] });
    expect(resolve).toHaveBeenCalledWith('pi');
    const [file, args, options] = run.mock.calls[0];
    expect([file, args]).toEqual([fakeBinary('pi'), ['--list-models']]);
    const childPath = Object.entries(options?.env ?? {}).find(([key]) => key.toLowerCase() === 'path')?.[1];
    expect(childPath?.split(delimiter)[0]).toBe(dirname(fakeBinary('pi')));
  });

  it('uses the configured Codex catalog in preference to cache, filters hidden entries and adds the selected model', async () => {
    const { codex } = configFixture();
    writeFileSync(join(codex, 'config.toml'), [
      'model = "gateway/current" # selected model',
      "model_catalog_json = 'custom catalog.json'",
      '[model_providers.gateway]', 'model = "nested/ignored"',
    ].join('\n'));
    writeFileSync(join(codex, 'custom catalog.json'), JSON.stringify({ models: [
      { slug: 'gateway/first', display_name: 'First model', visibility: 'list', supported_reasoning_levels: [
        { effort: 'medium' }, { effort: 'high' }, { effort: 'medium' }, { effort: 'bad effort' },
      ] },
      { slug: 'plain-model', provider: 'provider-name', display_name: 'Plain model' },
      { slug: 'gateway/hidden', visibility: 'hide' },
      { slug: '-invalid' }, { slug: 'gateway/first' },
    ] }));
    writeFileSync(join(codex, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'old/cache' }] }));
    const { scanner, run, resolve } = scannerFixture();
    expect(await scanner.listModels('codex')).toMatchObject({ source: 'cli', models: [
      { id: 'gateway/first', label: 'First model', provider: 'gateway', thinkingLevels: ['medium', 'high'], source: 'cli' },
      { id: 'plain-model', label: 'Plain model', provider: 'provider-name', source: 'cli' },
      { id: 'gateway/current', label: 'gateway/current', provider: 'gateway', source: 'cli' },
    ] });
    expect(run).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('falls back to the Codex cache when the configured catalog is invalid and retains all-hidden valid rows', async () => {
    const { codex } = configFixture();
    writeFileSync(join(codex, 'config.toml'), 'model_catalog_json = "invalid.json"\nmodel = "manual-model"');
    writeFileSync(join(codex, 'invalid.json'), '{broken');
    const cache = join(codex, 'models_cache.json');
    writeFileSync(cache, JSON.stringify({ models: [
      { slug: 'cached-first', visibility: 'hide' }, { slug: 'cached-second', visibility: 'hide' },
    ] }));
    const { scanner } = scannerFixture();
    expect((await scanner.listModels('codex')).models.map((model) => model.id)).toEqual(['cached-first', 'cached-second', 'manual-model']);
    writeFileSync(cache, JSON.stringify({ models: [{ slug: 'updated' }] }));
    expect((await scanner.listModels('codex', { refresh: true })).models.map((model) => model.id)).toEqual(['updated', 'manual-model']);
  });

  it('merges Claude model IDs from both settings files and inherited model variables without contacting a service', async () => {
    const { claude, fetchModels } = configFixture();
    vi.stubEnv('ANTHROPIC_MODEL', 'gateway/process');
    vi.stubEnv('CLAUDE_CODE_SUBAGENT_MODEL', 'subagent');
    vi.stubEnv('CLAUDE_CODE_MODEL_CAPABILITIES', 'process-cap=effort');
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({
      model: 'gateway/selected', availableModels: ['sonnet', 'gateway/selected', 'bad model', null],
      env: { ANTHROPIC_MODEL: 'gateway/configured', ANTHROPIC_DEFAULT_SONNET_MODEL: 'gateway/sonnet',
        ANTHROPIC_SMALL_FAST_MODEL: 'gateway/fast', CLAUDE_CODE_MODEL_CAPABILITIES: 'effort;cap-model=effort,thinking;gateway/*=effort' },
    }));
    writeFileSync(join(claude, 'settings.local.json'), JSON.stringify({
      availableModels: ['local-model', 'sonnet'], env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'gateway/opus', CLAUDE_CODE_SUBAGENT_MODEL: 'local-subagent' },
    }));
    const { scanner, run } = scannerFixture();
    const result = await scanner.listModels('claude');
    expect(result.source).toBe('cli');
    expect(new Set(result.models.map((model) => model.id))).toEqual(new Set([
      'gateway/process', 'subagent', 'process-cap', 'gateway/selected', 'sonnet', 'gateway/configured',
      'gateway/sonnet', 'gateway/fast', 'cap-model', 'local-model', 'gateway/opus', 'local-subagent',
    ]));
    expect(result.models).toHaveLength(12);
    expect(result.models.every((model) => model.source === 'cli')).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it('merges the configured Claude service catalog using a four-second deadline and explicit credentials', async () => {
    const { claude, fetchModels } = configFixture();
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ model: 'gateway/one', env: {
      ANTHROPIC_BASE_URL: 'https://models.invalid/anthropic/v1/', ANTHROPIC_API_KEY: 'fixture-key',
    } }));
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'fixture-token');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchModels.mockResolvedValueOnce(new Response(JSON.stringify({ data: [
      { id: 'gateway/one', display_name: 'One model', owned_by: 'gateway' },
      { id: 'gateway/two' }, { id: '-invalid' }, null,
    ] })));
    const { scanner } = scannerFixture();
    const result = await scanner.listModels('claude');
    expect(result).toMatchObject({ source: 'cli', models: [
      { id: 'gateway/one', label: 'One model', provider: 'gateway', source: 'cli' },
      { id: 'gateway/two', label: 'gateway/two', provider: 'gateway', source: 'cli' },
    ] });
    const [url, request] = fetchModels.mock.calls[0];
    expect(String(url)).toBe('https://models.invalid/anthropic/v1/models');
    expect(new Headers(request?.headers).get('x-api-key')).toBe('fixture-key');
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer fixture-token');
    expect(request).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) });
    expect(timeout).toHaveBeenCalledWith(4_000);
    expect(JSON.stringify(result)).not.toMatch(/fixture-(?:key|token)/);
    // The local choice is still usable after a gateway failure.
    fetchModels.mockRejectedValueOnce(new Error('fixture-key fixture-token'));
    expect(await scanner.listModels('claude', { refresh: true })).toMatchObject({ source: 'cli', models: [{ id: 'gateway/one' }] });
  });

  it.each([
    { base: undefined, key: 'fixture-key', url: 'https://api.anthropic.com/v1/models' },
    { base: 'http://models.invalid/', key: undefined, url: 'http://models.invalid/v1/models' },
  ])('probes Claude only with explicit endpoint or API-key configuration ($url) and masks failure details', async ({ base, key, url }) => {
    const { fetchModels } = configFixture();
    vi.stubEnv('ANTHROPIC_BASE_URL', base);
    vi.stubEnv('ANTHROPIC_API_KEY', key);
    fetchModels.mockRejectedValueOnce(new Error('fixture-key: upstream request failed'));
    const { scanner } = scannerFixture();
    const result = await scanner.listModels('claude');
    expect(result).toMatchObject({ source: 'fallback', fallbackReason: 'failed' });
    expect(String(fetchModels.mock.calls[0][0])).toBe(url);
    expect(JSON.stringify(result)).not.toContain('fixture-key');
  });

  it('rejects non-HTTP Claude endpoint configuration without making a request', async () => {
    const { fetchModels } = configFixture();
    vi.stubEnv('ANTHROPIC_BASE_URL', 'file:///model-service');
    vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-key');
    expect(await new CliScanner().listModels('claude')).toMatchObject({ source: 'fallback', fallbackReason: 'failed' });
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it.each(['gemini-configured', { name: 'gemini-configured' }])('merges Gemini config and environment models (%j)', async (model) => {
    const { gemini, fetchModels } = configFixture();
    writeFileSync(join(gemini, '.gemini', 'settings.json'), JSON.stringify({ model }));
    vi.stubEnv('GEMINI_MODEL', 'gemini-from-env');
    expect(await new CliScanner().listModels('gemini')).toMatchObject({ source: 'cli', models: [
      { id: 'gemini-configured', label: 'gemini-configured', source: 'cli' },
      { id: 'gemini-from-env', label: 'gemini-from-env', source: 'cli' },
    ] });
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it('uses the native default home paths for Codex, Claude and Gemini with no overrides', async () => {
    const { root, fetchModels } = configFixture();
    vi.mocked(os.homedir).mockReturnValue(root);
    for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME']) vi.stubEnv(key, undefined);
    for (const directory of ['.codex', '.claude', '.gemini']) mkdirSync(join(root, directory));
    writeFileSync(join(root, '.codex', 'config.toml'), 'model = "codex-home"');
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-home' }));
    writeFileSync(join(root, '.gemini', 'settings.json'), JSON.stringify({ model: { name: 'gemini-home' } }));
    const scanner = new CliScanner();
    for (const id of ['codex', 'claude', 'gemini'] as const) {
      expect(await scanner.listModels(id)).toMatchObject({ source: 'cli', models: [{ id: `${id}-home` }] });
    }
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'linux', executable: '/fixture/tool/bin/pi', home: '/fixture/home', env: { PATH: '/custom/bin:/fixture/tool/bin', KEEP: 'yes' }, pathKey: 'PATH', delimiter: ':', required: ['/fixture/tool/bin', '/custom/bin', '/fixture/home/.local/bin', '/usr/bin'] },
    { platform: 'darwin', executable: '/fixture/tool/bin/pi', home: '/fixture/home', env: { PATH: '', KEEP: 'yes' }, pathKey: 'PATH', delimiter: ':', required: ['/fixture/tool/bin', '/fixture/home/.local/bin', '/opt/homebrew/bin'] },
    { platform: 'win32', executable: 'C:\\Tools\\pi.exe', home: 'C:\\Fixture', env: { Path: 'C:\\Custom;C:\\TOOLS', KEEP: 'yes' }, pathKey: 'Path', delimiter: ';', required: ['C:\\Tools', 'C:\\Custom', 'C:\\Fixture\\AppData\\Roaming\\npm', 'C:\\Program Files\\nodejs'] },
  ] as const)('includes the CLI directory and standard discovery paths for $platform', ({ platform, executable, home, env, pathKey, delimiter, required }) => {
    const childEnv = buildModelDiscoveryEnv(executable, platform, env, home);
    const paths = childEnv[pathKey]!.split(delimiter);
    expect(paths[0]).toBe(required[0]);
    expect(paths).toEqual(expect.arrayContaining(required));
    expect(new Set(paths.map((path) => platform === 'win32' ? path.toLowerCase() : path)).size).toBe(paths.length);
    expect(Object.keys(childEnv).filter((key) => key.toLowerCase() === 'path')).toEqual([pathKey]);
    expect(childEnv.KEEP).toBe('yes');
  });

  it('joins simultaneous refreshes and ordinary reads while other adapters finish independently', async () => {
    const { scanner, run } = scannerFixture();
    run.mockResolvedValueOnce(success('old\tOld'));
    await scanner.listModels('agy');
    const pending = Promise.withResolvers<execUtil.ExecFileCaptureResult>();
    run.mockReturnValueOnce(pending.promise);
    const refreshed = scanner.listModels('agy', { refresh: true });
    const regular = scanner.listModels('agy');
    const anotherRefresh = scanner.listModels('agy', { refresh: true });

    run.mockResolvedValueOnce(success('other/provider-model'));
    const other = await scanner.listModels('opencode');
    expect(other.models.map((model) => model.id)).toEqual(['other/provider-model']);
    expect(run).toHaveBeenCalledTimes(3);
    pending.resolve(success('new\tNew'));
    for (const result of await Promise.all([refreshed, regular, anotherRefresh])) {
      expect(result).toMatchObject({ adapterId: 'agy', cached: false, source: 'cli', models: [{ id: 'new' }] });
    }
    expect(await scanner.listModels('opencode')).toEqual({ ...other, cached: true });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each(['old-first', 'refresh-first'] as const)('supersedes a pending ordinary catalog with a refresh (%s)', async (order) => {
    const { scanner, run } = scannerFixture();
    const old = Promise.withResolvers<execUtil.ExecFileCaptureResult>();
    const next = Promise.withResolvers<execUtil.ExecFileCaptureResult>();
    run.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const ordinary = scanner.listModels('agy');
    const refreshed = scanner.listModels('agy', { refresh: true });
    expect(scanner.listModels('agy', { refresh: true })).toBe(refreshed);
    expect(scanner.listModels('agy')).toBe(refreshed);
    if (order === 'old-first') {
      old.resolve(success('obsolete\tOld'));
      await ordinary;
      expect(scanner.listModels('agy')).toBe(refreshed);
      next.resolve(success('updated\tNew'));
      await refreshed;
    } else {
      next.resolve(success('updated\tNew'));
      await refreshed;
      old.resolve(success('obsolete\tOld'));
      await ordinary;
    }
    expect(await scanner.listModels('agy')).toMatchObject({ cached: true, models: [{ id: 'updated' }] });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('expires after five minutes and refreshes a still-current catalog on request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.UTC(2026, 0, 1);
    vi.setSystemTime(start);
    const { scanner, run } = scannerFixture();
    run.mockResolvedValueOnce(success('a\tA')).mockResolvedValueOnce(success('b\tB')).mockResolvedValueOnce(success('c\tC'));
    const first = await scanner.listModels('agy');
    expect(first.checkedAt).toBe(new Date(start).toISOString());
    expect(ADAPTER_MODELS_TTL_MS).toBe(5 * 60_000);
    vi.setSystemTime(start + ADAPTER_MODELS_TTL_MS - 1);
    expect(await scanner.listModels('agy')).toEqual({ ...first, cached: true });
    expect(run).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + ADAPTER_MODELS_TTL_MS);
    expect(await scanner.listModels('agy')).toMatchObject({
      cached: false, checkedAt: new Date(start + ADAPTER_MODELS_TTL_MS).toISOString(), models: [{ id: 'b' }],
    });
    expect(await scanner.listModels('agy', { refresh: true })).toMatchObject({ cached: false, models: [{ id: 'c' }] });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('retries a failed discovery at the short fallback TTL boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.UTC(2026, 0, 1);
    vi.setSystemTime(start);
    const { scanner, run } = scannerFixture();
    run.mockResolvedValueOnce(success('')).mockResolvedValueOnce(success('recovered\tRecovered'));
    const fallback = await scanner.listModels('agy');
    expect(fallback).toMatchObject({ source: 'fallback', fallbackReason: 'failed', cached: false });
    expect(await scanner.listModels('agy')).toEqual({ ...fallback, cached: true });
    expect(ADAPTER_MODELS_FALLBACK_TTL_MS).toBeGreaterThanOrEqual(15_000);
    expect(ADAPTER_MODELS_FALLBACK_TTL_MS).toBeLessThanOrEqual(30_000);
    vi.setSystemTime(start + ADAPTER_MODELS_FALLBACK_TTL_MS - 1);
    expect(await scanner.listModels('agy')).toEqual({ ...fallback, cached: true });
    vi.setSystemTime(start + ADAPTER_MODELS_FALLBACK_TTL_MS);
    expect(await scanner.listModels('agy')).toMatchObject({ source: 'cli', cached: false, models: [{ id: 'recovered' }] });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('uses stable per-adapter presets for missing configuration and executables', async () => {
    const { fetchModels } = configFixture();
    const { scanner, resolve, run } = scannerFixture();
    resolve.mockReturnValue(undefined);
    const examples = {
      claude: 'sonnet', codex: 'gpt-5-codex', gemini: 'gemini-2.5-pro', pi: 'anthropic/claude-sonnet-4-6',
      agy: 'gemini-3-pro', omp: 'openai/gpt-5-codex', opencode: 'openai/gpt-5',
    };
    for (const [id, preset] of Object.entries(examples)) {
      const result = await scanner.listModels(id);
      expect(result).toMatchObject({ adapterId: id, cached: false, source: 'fallback', fallbackReason: 'not_found', warning: expect.stringMatching(/\S/) });
      expect(result.models.map((option) => option.id)).toContain(preset);
      expect(result.models.every((option) => option.source === 'fallback' && isValidModelSelector(option.id))).toBe(true);
      expect(await scanner.listModels(id)).toEqual({ ...result, cached: true });
    }
    expect(resolve.mock.calls).toEqual([['pi'], ['agy'], ['omp'], ['opencode']]);
    expect(fetchModels).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('does not resolve or run shell and custom adapters, including object property names', async () => {
    const { scanner, resolve, run } = scannerFixture();
    expect(await scanner.listModels('shell')).toMatchObject({ adapterId: 'shell', source: 'none', models: [] });
    for (const adapterId of ['custom/provider', 'constructor', '__proto__', 'toString', '../not-an-adapter', 'omp --help']) {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await scanner.listModels(adapterId)).toMatchObject({ adapterId, source: 'none', models: [], cached: false });
      }
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['omp.CmD', 'omp.BAT', 'omp.ps1'])('uses presets for the shell shim %s', async (name) => {
    const { scanner, resolve, run } = scannerFixture();
    resolve.mockReturnValue(join(tmpdir(), 'fixture with spaces', name));
    expect(await scanner.listModels('omp')).toMatchObject({ source: 'fallback', fallbackReason: 'unsupported', warning: expect.stringMatching(/executable/) });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['omp', success('{invalid')], ['omp', success('null')], ['omp', success('{"models":{}}')],
    ['omp', success('{"models":[{"kind":"embedding","selector":"p/embed"}]}')],
    ['agy', { stdout: 'partial\tPartial model', stderr: 'error', exitCode: 1 }],
    ['agy', { stdout: '', stderr: 'stderr-only\tNot a model', exitCode: 0 }],
    ['opencode', success('no provider or models')],
  ] as const)('returns presets when %s fails or yields no usable rows', async (adapterId, output) => {
    const { scanner, run } = scannerFixture();
    run.mockResolvedValue(output);
    const result = await scanner.listModels(adapterId);
    expect(result).toMatchObject({ source: 'fallback', fallbackReason: 'failed', warning: expect.stringMatching(/\S/) });
    expect(result.models.length).toBeGreaterThan(0);
    expect(result.models.every((option) => option.source === 'fallback')).toBe(true);
  });

  it('falls back on process timeout and retries successfully on refresh', async () => {
    const { scanner, run } = scannerFixture();
    // Fake timers cannot signal a real child process. Shorten execFile's deadline while retaining its kill signal.
    run.mockImplementationOnce((_file, _args, options) => capture(process.execPath, [
      '-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 2000);',
    ], { ...options, timeoutMs: 150 }));
    const timedOut = await scanner.listModels('agy');
    expect(run.mock.calls[0][2]).toMatchObject({ timeoutMs: 12_000, killSignal: 'SIGKILL' });
    expect(timedOut).toMatchObject({ source: 'fallback', warning: expect.stringMatching(/timed out/) });
    expect(await scanner.listModels('agy')).toEqual({ ...timedOut, cached: true });
    run.mockResolvedValueOnce(success('recovered\tRecovered'));
    expect(await scanner.listModels('agy', { refresh: true })).toMatchObject({ source: 'cli', models: [{ id: 'recovered' }] });
  });
});

describe('GET /api/adapters/:adapterId/models', () => {
  it('serves an authenticated, cached and refreshable catalog from an isolated daemon', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), '24h-http-models-'));
    let daemon: DaemonServerHandle | undefined;
    try {
      daemon = await startDaemonServer({
        host: '127.0.0.1', port: 0, dbPath: ':memory:', dataDir, authToken: 'model-test-token',
        enablePatrolScheduler: false, enableAutoStartPanes: false,
      });
      // `node models ls --json` runs this local script directly on POSIX and Windows.
      function writeCatalog(selector: string) {
        const stdout = JSON.stringify({ models: [{ kind: 'chat', name: 'Fixture', selector }] });
        writeFileSync(join(dataDir, 'models'), [
          `if (JSON.stringify(process.argv.slice(2)) !== '["ls","--json"]') process.exitCode = 64;`,
          `else process.stdout.write(${JSON.stringify(stdout)});`,
        ].join('\n'));
      }
      writeCatalog('fixture/first');
      const resolve = vi.spyOn(daemon.scanner, 'resolveCommand').mockReturnValue(process.execPath);
      const run = vi.spyOn(execUtil, 'execFileCapture').mockImplementation((file, args, options) =>
        capture(file, args, { ...options, cwd: dataDir }));
      const base = daemon.url;
      const get = async (id: string, query = '') => {
        const response = await fetch(`${base}${API_ROUTES.adapterModels(id)}${query}`, {
          headers: { Authorization: 'Bearer model-test-token' },
        });
        expect(response.status).toBe(200);
        return await response.json() as GetAdapterModelsResponse;
      };
      const unauthorized = await fetch(`${base}${API_ROUTES.adapterModels('omp')}`);
      expect(unauthorized.status).toBe(401);
      expect(resolve).not.toHaveBeenCalled();
      const first = await get('omp');
      expect(first).toMatchObject({ adapterId: 'omp', source: 'cli', cached: false, models: [{ id: 'fixture/first' }] });
      writeCatalog('fixture/updated');
      expect(await get('omp')).toEqual({ ...first, cached: true });
      expect(await get('omp', '?refresh=1')).toMatchObject({ cached: false, models: [{ id: 'fixture/updated' }] });
      expect(await get('custom/provider')).toMatchObject({ adapterId: 'custom/provider', source: 'none', models: [] });
      expect(await get('shell')).toMatchObject({ adapterId: 'shell', source: 'none', models: [] });
      expect(resolve.mock.calls).toEqual([['omp'], ['omp']]);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      try {
        await daemon?.stop();
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });
});
