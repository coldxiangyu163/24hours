import { ADAPTER_MODELS_FALLBACK_TTL_MS, ADAPTER_MODELS_TTL_MS, type GetAdapterModelsResponse } from '@24hours/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, DaemonApiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { useAppStore } from '../src/store/appStore';

function catalog(adapterId: string, id: string): GetAdapterModelsResponse {
  return { adapterId, source: 'cli', checkedAt: new Date().toISOString(), models: [{ id, label: id, source: 'cli' }] };
}

const state = useAppStore.getState;
const original = useAppStore.getInitialState();

afterEach(() => {
  useAppStore.setState(original, true);
  apiClient.setConfig(original.daemonUrl, original.authToken);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('renderer adapter model discovery', () => {
  it('requests one encoded adapter from the configured daemon and passes the refresh flag', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(catalog('custom/cli', 'model')), {
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonApiClient('https://models.invalid/', 'token');
    expect((await client.getAdapterModels('custom/cli', true)).models[0]?.id).toBe('model');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://models.invalid/api/adapters/custom%2Fcli/models?refresh=1');
    expect(init.headers.get('Authorization')).toBe('Bearer token');
  });

  it('shares pending discovery, caches by adapter and bypasses the cache on refresh or expiry', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<GetAdapterModelsResponse>();
    const get = vi.spyOn(apiClient, 'getAdapterModels').mockImplementationOnce(() => first.promise)
      .mockImplementation(async (id) => catalog(id, `next-${id}`));
    const load = state().fetchAdapterModels;
    const dev = load('omp');
    const review = load('omp');
    await load('shell', true);
    await load('agy');
    expect(state().adapterModels.get('omp')?.loading).toBe(true);
    expect(state().adapterModels.get('agy')?.result?.models[0]?.id).toBe('next-agy');
    first.resolve(catalog('omp', 'first-omp'));
    await Promise.all([dev, review]);
    await load('omp');
    expect(get.mock.calls).toEqual([['omp', false], ['agy', false]]);

    await load('omp', true);
    expect(state().adapterModels.get('omp')?.result?.models[0]?.id).toBe('next-omp');
    vi.advanceTimersByTime(ADAPTER_MODELS_TTL_MS + 1);
    await load('omp');
    expect(get.mock.calls.slice(2)).toEqual([['omp', true], ['omp', false]]);
  });

  it.each(['old-first', 'refresh-first'] as const)('lets an explicit refresh replace an ordinary request (%s)', async (order) => {
    const first = Promise.withResolvers<GetAdapterModelsResponse>();
    const next = Promise.withResolvers<GetAdapterModelsResponse>();
    const get = vi.spyOn(apiClient, 'getAdapterModels').mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const load = state().fetchAdapterModels;
    const ordinary = load('codex');
    expect(state().adapterModels.get('codex')).toMatchObject({ loading: true, refreshing: false });
    const refreshed = load('codex', true);
    expect(load('codex', true)).toBe(refreshed);
    expect(load('codex')).toBe(refreshed);
    expect(state().adapterModels.get('codex')).toMatchObject({ loading: true, refreshing: true });
    if (order === 'old-first') {
      first.resolve(catalog('codex', 'outdated'));
      await ordinary;
      expect(state().adapterModels.get('codex')).toMatchObject({ loading: true, refreshing: true });
      expect(load('codex')).toBe(refreshed);
      next.resolve(catalog('codex', 'updated'));
      await refreshed;
    } else {
      next.resolve(catalog('codex', 'updated'));
      await refreshed;
      first.resolve(catalog('codex', 'outdated'));
      await ordinary;
    }
    expect(state().adapterModels.get('codex')).toMatchObject({ loading: false, result: { models: [{ id: 'updated' }] } });
    await load('codex');
    expect(get.mock.calls).toEqual([['codex', false], ['codex', true]]);
  });

  it('expires a cached daemon response five minutes after discovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(apiClient, 'getAdapterModels').mockResolvedValueOnce({
      ...catalog('agy', 'cached'), cached: true,
      checkedAt: new Date(Date.now() - ADAPTER_MODELS_TTL_MS + 1000).toISOString(),
    }).mockResolvedValueOnce(catalog('agy', 'fresh'));
    await state().fetchAdapterModels('agy');
    vi.advanceTimersByTime(1001);
    await state().fetchAdapterModels('agy');
    expect(state().adapterModels.get('agy')?.result?.models[0]?.id).toBe('fresh');
  });

  it('retries a cached fallback after its shorter TTL measured from the daemon discovery time', async () => {
    vi.useFakeTimers();
    const fallback = catalog('claude', 'sonnet');
    const get = vi.spyOn(apiClient, 'getAdapterModels').mockResolvedValueOnce({
      ...fallback, source: 'fallback', fallbackReason: 'failed', cached: true,
      checkedAt: new Date(Date.now() - ADAPTER_MODELS_FALLBACK_TTL_MS + 1000).toISOString(),
      models: fallback.models.map((model) => ({ ...model, source: 'fallback' })),
    }).mockResolvedValueOnce(catalog('claude', 'recovered'));
    const load = state().fetchAdapterModels;
    await load('claude');
    vi.advanceTimersByTime(999);
    await load('claude');
    expect(get).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await load('claude');
    expect(state().adapterModels.get('claude')?.result?.models[0]?.id).toBe('recovered');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the last choices on transport failure and permits a retry', async () => {
    const get = vi.spyOn(apiClient, 'getAdapterModels').mockResolvedValueOnce(catalog('agy', 'old'))
      .mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(catalog('agy', 'new'));
    const load = state().fetchAdapterModels;
    await load('agy');
    await load('agy', true);
    expect(state().adapterModels.get('agy')).toMatchObject({ loading: false, error: 'Disconnected', result: { models: [{ id: 'old' }] } });
    await load('agy');
    expect(state().adapterModels.get('agy')?.result?.models[0]?.id).toBe('new');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('discards late responses across daemon and credential changes, including a return to the first URL', async () => {
    vi.stubGlobal('window', {});
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(DaemonApiClient.prototype, 'listWorkspaces').mockResolvedValue({ workspaces: [], summaries: {} });
    useAppStore.setState({ fetchHealth: async () => null, fetchAdapters: async () => {}, fetchWorkspaces: async () => {} });
    const first = Promise.withResolvers<GetAdapterModelsResponse>();
    const second = Promise.withResolvers<GetAdapterModelsResponse>();
    vi.spyOn(apiClient, 'getAdapterModels').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(catalog('omp', 'current'));
    const { setDaemonTarget, fetchAdapterModels } = state();
    await setDaemonTarget('https://one.invalid', 'first');
    const oldA = fetchAdapterModels('omp');
    await setDaemonTarget('https://two.invalid', 'second');
    const oldB = fetchAdapterModels('omp');
    await setDaemonTarget('https://one.invalid', 'first');
    await fetchAdapterModels('omp');
    first.resolve(catalog('omp', 'obsolete-A'));
    second.resolve(catalog('omp', 'obsolete-B'));
    await Promise.all([oldA, oldB]);
    expect(state().adapterModels.get('omp')?.result?.models[0]?.id).toBe('current');
    await setDaemonTarget('https://one.invalid', 'different');
    expect(state().adapterModels.has('omp')).toBe(false);
  });
});
