// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWebLoginHtml } from '../src/webLogin.js';

afterEach(() => {
  window.localStorage.clear();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('keeps the isolated login page localized, masks on blur, blocks repeated attempts and checks the session', async () => {
  vi.useFakeTimers();
  const doc = new DOMParser().parseFromString(renderWebLoginHtml('test'), 'text/html');
  const input = doc.querySelector('input')!;
  const language = doc.querySelector<HTMLButtonElement>('#language')!;
  const submit = doc.querySelector<HTMLButtonElement>('#submit-btn')!;
  const error = doc.querySelector('#error-box')!;
  const form = doc.querySelector('form')!;
  const reload = vi.fn();
  window.localStorage.setItem('24hours:locale', 'zh-CN');
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
    .mockResolvedValueOnce(Response.json({ authenticated: true }))
    .mockResolvedValueOnce(Response.json({ authenticated: false }))
    .mockResolvedValueOnce(Response.json({ authenticated: true }))
    .mockResolvedValueOnce(Response.json({ authenticated: true }));
  const events = new window.EventTarget();
  runInNewContext(doc.scripts[0]!.textContent!, {
    document: doc, window: { addEventListener: events.addEventListener.bind(events), matchMedia: () => ({ matches: false }) },
    navigator: { language: 'en' }, location: { host: 'test.invalid', reload }, localStorage: window.localStorage,
    AbortController, fetch, Date, setTimeout, clearTimeout,
  });
  const send = () => form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(doc.documentElement.lang).toBe('zh-CN');
  send();
  expect(fetch).not.toHaveBeenCalled();
  expect(error.textContent).toContain('请输入');
  language.click();
  expect(doc.documentElement.lang).toBe('en');
  input.value = 'fixture-only';
  doc.querySelector<HTMLButtonElement>('#visibility')!.click();
  expect(input.type).toBe('text');
  events.dispatchEvent(new Event('blur'));
  expect(input.type).toBe('password');
  send();
  send();
  await vi.advanceTimersByTimeAsync(10);
  expect(submit.disabled).toBe(true);
  expect(error.textContent).toContain('Too many');
  send();
  await vi.advanceTimersByTimeAsync(2000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(submit.disabled).toBe(false);
  send();
  await vi.advanceTimersByTimeAsync(1);
  expect(error.textContent).toContain('cookies');
  expect(reload).not.toHaveBeenCalled();
  send();
  await vi.advanceTimersByTimeAsync(1);
  expect(reload).toHaveBeenCalledOnce();
  expect(input.value).toBe('');
  expect([...Object.keys(localStorage)]).toEqual(['24hours:locale']);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/auth/login', '/api/auth/login', '/api/auth/session', '/api/auth/login', '/api/auth/session',
  ]);
});
