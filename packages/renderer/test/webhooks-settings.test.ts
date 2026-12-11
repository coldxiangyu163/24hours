// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestWebhookResponse, WebhookTarget, WorkspaceConfig } from '@24hours/shared';
import { SettingsView } from '../src/components/settings/SettingsView';
import { WebhooksSection } from '../src/components/settings/WebhooksSection';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-07T12:00:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makeWorkspace(id = 'ws-1', name = 'Alpha'): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    autoStartPanes: false,
    patrols: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    panes: [],
  };
}

function makeWebhook(overrides: Partial<WebhookTarget> = {}): WebhookTarget {
  return {
    id: 'whk-1',
    name: 'Ops Slack',
    url: 'https://hooks.slack.com/services/T000/B000/XXXX',
    template: 'slack',
    enabled: true,
    alertKinds: ['verify_failed', 'merge_ready'],
    allowPrivateHost: false,
    hasSecret: true,
    lastStatus: 200,
    lastDeliveredAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = host.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing [data-testid="${id}"]`);
  return el;
}

function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return host.querySelector<T>(`[data-testid="${id}"]`);
}

function click(el: HTMLElement) {
  return act(async () => {
    el.click();
  });
}

/** Select 是自建下拉：点开触发键，再点弹层里对应的选项（弹层挂在 body 上）。 */
async function choose(testId: string, value: string) {
  await click(byId(testId));
  const option = document.querySelector<HTMLElement>(`[data-testid="${testId}-listbox"] [role="option"][data-value="${value}"]`);
  if (!option) throw new Error(`Missing option ${value} in ${testId}`);
  await click(option);
}

function fill(control: HTMLInputElement, value: string) {
  return act(async () => {
    const proto = Object.getPrototypeOf(control);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(control, value);
    } else {
      control.value = value;
    }
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network call')));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Settings WebhooksSection & SettingsView integration', () => {
  it.each(['en', 'zh-CN'] as const)(
    'auto-expands Tools & connections for webhooks tab and masks Telegram tokens in %s',
    async (locale) => {
      const ws = makeWorkspace();
      const tg = makeWebhook({
        id: 'whk-tg',
        name: 'TG Alerts',
        template: 'telegram',
        url: 'https://api.telegram.org/bot123456:SENSITIVE_TOKEN/sendMessage',
        chatId: '-1001234',
        hasSecret: false,
      });
      const fetchWebhooks = vi.fn().mockResolvedValue([tg]);

      await act(async () => {
        useAppStore.setState({
          locale,
          activeView: 'settings',
          settingsTab: 'webhooks',
          activeWorkspace: ws,
          activeWorkspaceId: ws.id,
          workspaces: [ws],
          webhooks: [tg],
          fetchWebhooks,
        });
        root.render(createElement(SettingsView, { activeTabOverride: 'webhooks' }));
      });

      expect(byId('settings-tab-webhooks')).toBeTruthy();
      expect(byId('webhooks-section')).toBeTruthy();
      const cardText = byId('webhook-item-whk-tg').textContent ?? '';
      expect(cardText).toContain('TG Alerts');
      expect(cardText).toContain('/bot<redacted>/sendMessage');
      expect(cardText).not.toContain('SENSITIVE_TOKEN');
      expect(fetchWebhooks).toHaveBeenCalledTimes(1);
    },
  );

  it('creates Telegram webhook with chatId/alertKinds/allowPrivateHost/secret, edits with keep-or-clear secret, tests, toggles, and deletes', async () => {
    const ws = makeWorkspace();
    const existing = makeWebhook();

    const fetchWebhooks = vi.fn().mockResolvedValue([existing]);
    const createWebhook = vi.fn().mockResolvedValue(
      makeWebhook({
        id: 'whk-2',
        name: 'Local TG',
        template: 'telegram',
        url: 'http://127.0.0.1:9001/bot1:abc/sendMessage',
        chatId: '-100555',
        allowPrivateHost: true,
        hasSecret: true,
      }),
    );
    const updateWebhook = vi.fn().mockResolvedValue(existing);
    const deleteWebhook = vi.fn().mockResolvedValue(true);
    const testResult: TestWebhookResponse = { ok: true, statusCode: 200, latencyMs: 18 };
    const testWebhook = vi.fn().mockResolvedValue(testResult);

    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        workspaces: [ws],
        webhooks: [existing],
        fetchWebhooks,
        createWebhook,
        updateWebhook,
        deleteWebhook,
        testWebhook,
      });
      root.render(createElement(WebhooksSection));
    });

    // 1. Add form: switch to telegram reveals chatId, toggle allowPrivateHost, uncheck one alert kind, submit
    await click(byId('webhook-add-button'));
    expect(query('webhook-form-chat-id')).toBeNull();
    await choose('webhook-form-template', 'telegram');
    expect(byId('webhook-form-template').getAttribute('data-value')).toBe('telegram');
    expect(byId('webhook-form-chat-id')).toBeTruthy();
    await fill(byId<HTMLInputElement>('webhook-form-name'), 'Local TG');
    await fill(byId<HTMLInputElement>('webhook-form-url'), 'http://127.0.0.1:9001/bot1:abc/sendMessage');
    await fill(byId<HTMLInputElement>('webhook-form-chat-id'), '-100555');
    await fill(byId<HTMLInputElement>('webhook-form-secret'), 'new-secret');
    await click(byId('webhook-form-allow-private-host'));
    await click(byId('webhook-form-alert-kind-pane_exited'));

    await click(byId('webhook-form-submit'));
    expect(createWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Local TG',
        url: 'http://127.0.0.1:9001/bot1:abc/sendMessage',
        template: 'telegram',
        chatId: '-100555',
        allowPrivateHost: true,
        secret: 'new-secret',
        enabled: true,
      }),
    );
    const createdKinds = createWebhook.mock.calls[0]![0].alertKinds as string[];
    expect(createdKinds).not.toContain('pane_exited');
    expect(createdKinds).toContain('merge_ready');

    // 2. Edit existing webhook with masked URL & hasSecret: true -> unchanged URL & blank secret omit both `url` and `secret`
    await click(byId('webhook-edit-whk-1'));
    expect(byId<HTMLInputElement>('webhook-form-url').value).toBe(
      'https://hooks.slack.com/services/<redacted>',
    );
    await fill(byId<HTMLInputElement>('webhook-form-name'), 'Ops Slack Updated');
    await click(byId('webhook-form-submit'));
    expect(updateWebhook).toHaveBeenCalledTimes(1);
    const keepPayload = updateWebhook.mock.calls[0]![1] as Record<string, unknown>;
    expect(keepPayload.name).toBe('Ops Slack Updated');
    expect('url' in keepPayload).toBe(false);
    expect('secret' in keepPayload).toBe(false);

    // 2b. Edit existing webhook clearing URL to blank ALSO omits `url`; entering a new URL sends `url`
    await click(byId('webhook-edit-whk-1'));
    await fill(byId<HTMLInputElement>('webhook-form-url'), '');
    await click(byId('webhook-form-submit'));
    expect(updateWebhook).toHaveBeenCalledTimes(2);
    expect('url' in (updateWebhook.mock.calls[1]![1] as Record<string, unknown>)).toBe(false);

    await click(byId('webhook-edit-whk-1'));
    await fill(
      byId<HTMLInputElement>('webhook-form-url'),
      'https://hooks.slack.com/services/T999/B999/NEW_TOKEN',
    );
    await click(byId('webhook-form-submit'));
    expect(updateWebhook).toHaveBeenCalledTimes(3);
    expect(updateWebhook.mock.calls[2]![1]).toMatchObject({
      url: 'https://hooks.slack.com/services/T999/B999/NEW_TOKEN',
    });

    // 3. Edit existing webhook and check "Clear saved secret" -> sends `secret: null` and omits unchanged `url`
    await click(byId('webhook-edit-whk-1'));
    await click(byId('webhook-form-clear-secret'));
    await click(byId('webhook-form-submit'));
    expect(updateWebhook).toHaveBeenCalledTimes(4);
    expect(updateWebhook.mock.calls[3]![1]).toMatchObject({ secret: null });
    expect('url' in (updateWebhook.mock.calls[3]![1] as Record<string, unknown>)).toBe(false);

    // 4. Inline enable/disable switch
    await click(byId('webhook-toggle-whk-1'));
    expect(updateWebhook).toHaveBeenCalledWith('whk-1', { enabled: false });

    // 5. Test webhook button renders inline result
    await click(byId('webhook-test-whk-1'));
    expect(testWebhook).toHaveBeenCalledWith('whk-1');
    expect(byId('webhook-test-result-whk-1').textContent).toContain('200');
    expect(byId('webhook-test-result-whk-1').textContent).toContain('18ms');

    // 6. Delete webhook opens confirm dialog and invokes deleteWebhook
    await click(byId('webhook-delete-whk-1'));
    expect(byId('confirm-dialog')).toBeTruthy();
    await click(byId('confirm-dialog-confirm'));
    expect(deleteWebhook).toHaveBeenCalledWith('whk-1');
  });

  it('resets webhooks state on daemon switch and auto-refetches WebhooksSection when daemonUrl changes', async () => {
    const machineAHook = makeWebhook({ id: 'whk-a', name: 'Machine A Hook' });
    const machineBHook = makeWebhook({ id: 'whk-b', name: 'Machine B Hook' });

    const fetchWebhooks = vi
      .fn()
      .mockResolvedValue([machineBHook])
      .mockResolvedValueOnce([machineAHook]);

    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        daemonUrl: 'http://127.0.0.1:24042',
        activeMachineId: 'local',
        webhooks: [machineAHook],
        fetchWebhooks,
      });
      root.render(createElement(WebhooksSection));
    });

    expect(fetchWebhooks).toHaveBeenCalledTimes(1);
    expect(byId('webhook-item-whk-a').textContent).toContain('Machine A Hook');

    // Open an edit draft on Machine A, then switch daemon target -> draft resets & fetchWebhooks re-runs
    await click(byId('webhook-edit-whk-a'));
    expect(byId('webhook-form')).toBeTruthy();

    await act(async () => {
      useAppStore.setState({
        daemonUrl: 'https://remote-b.example.com:24042',
        activeMachineId: 'http_b',
        webhooks: [],
      });
    });

    expect(query('webhook-form')).toBeNull();
    expect(fetchWebhooks).toHaveBeenCalledTimes(2);

    // Verify store-level setDaemonTarget resets stale webhooks when switching to a new daemon URL
    await act(async () => root.unmount());
    root = createRoot(host);
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes('/api/workspaces')) {
        return Promise.resolve(
          new Response(JSON.stringify({ workspaces: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (urlStr.includes('/api/health')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, version: '0.1.0', platform: 'linux' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (urlStr.includes('/api/adapters')) {
        return Promise.resolve(
          new Response(JSON.stringify({ adapters: [], templates: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ webhooks: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      useAppStore.setState({
        daemonUrl: 'http://127.0.0.1:24042',
        webhooks: [machineAHook],
      });
    });
    await act(async () => {
      await useAppStore
        .getState()
        .setDaemonTarget('http://127.0.0.1:24999', '', { silent: true, persistToDesktop: false });
    });
    expect(useAppStore.getState().webhooks).toEqual([]);
  });
});
