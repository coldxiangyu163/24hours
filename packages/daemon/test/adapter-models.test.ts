import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_MODELS_TTL_MS, API_ROUTES, isValidModelSelector, type GetAdapterModelsResponse } from '@24hours/shared';
import * as execUtil from '../src/execUtil.js';
import { CliScanner } from '../src/scanner.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';

const capture = execUtil.execFileCapture;
const success = (stdout: string): execUtil.ExecFileCaptureResult => ({ stdout, stderr: '', exitCode: 0 });
const fakeBinary = (name: string) => join(tmpdir(), '24hours model fixtures', `${name}.exe`);

function scannerFixture() {
  const scanner = new CliScanner();
  const resolve = vi.spyOn(scanner, 'resolveCommand').mockImplementation(fakeBinary);
  const run = vi.spyOn(execUtil, 'execFileCapture').mockResolvedValue(success(''));
  return { scanner, resolve, run };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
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
    expect(run).toHaveBeenCalledWith(fakeBinary('omp'), ['models', 'ls', '--json'], {
      timeoutMs: 12_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    });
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

  it('uses stable per-adapter presets for unsupported discovery and missing binaries', async () => {
    const { scanner, resolve, run } = scannerFixture();
    resolve.mockReturnValue(undefined);
    const examples = {
      claude: 'sonnet', codex: 'gpt-5-codex', gemini: 'gemini-2.5-pro', pi: 'anthropic/claude-sonnet-4-6',
      agy: 'gemini-3-pro', omp: 'openai/gpt-5-codex', opencode: 'openai/gpt-5',
    };
    for (const [id, preset] of Object.entries(examples)) {
      const result = await scanner.listModels(id);
      expect(result).toMatchObject({ adapterId: id, cached: false, source: 'fallback', warning: expect.stringMatching(/\S/) });
      expect(result.models.map((option) => option.id)).toContain(preset);
      expect(result.models.every((option) => option.source === 'fallback' && isValidModelSelector(option.id))).toBe(true);
      expect(await scanner.listModels(id)).toEqual({ ...result, cached: true });
    }
    expect(resolve.mock.calls).toEqual([['agy'], ['omp'], ['opencode']]);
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
    expect(await scanner.listModels('omp')).toMatchObject({ source: 'fallback', warning: expect.stringMatching(/executable/) });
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
    expect(result).toMatchObject({ source: 'fallback', warning: expect.stringMatching(/\S/) });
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
