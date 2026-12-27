import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { WINDOW_DRAFT_PREFIX as prefix } from '@24hours/shared';
import { isHostedWebOrigin, resolveWorkspaceOrderTargetKey } from './storagePrefs';
import type { AppState } from './types';

// Draft text belongs to this window. Keep it out of long-lived preferences,
// workspace snapshots and cross-tab notifications.
const volatile = new Map<string, string>();
const subscribers = new Set<() => void>();
let generation = 0;

type Context = Pick<AppState, 'daemonUrl' | 'activeMachineId' | 'activeWorkspace' | 'webAuthSession' | 'webSessionExit'>;

export function draftKey(state: Context, kind = 'new-task'): string | null {
  const workspace = state.activeWorkspace;
  if (!workspace || state.webSessionExit || typeof window === 'undefined') return null;
  const hosted = !window.twentyFourHours && isHostedWebOrigin(window.location);
  const session = state.webAuthSession;
  const initialScope = hosted && !session && typeof document !== 'undefined'
    ? document.querySelector<HTMLMetaElement>('meta[name="24hours-draft-scope"]')?.content : undefined;
  const scope = hosted ? initialScope ?? (session?.authRequired ? session.draftScope : 'anonymous') : undefined;
  const temporary = hosted && (!scope || (!session && !initialScope));
  const host = resolveWorkspaceOrderTargetKey(state);
  return (temporary ? 'memory:' : '') + prefix + JSON.stringify([scope, host, workspace.id, kind]);
}

export function draftGeneration() {
  return generation;
}

function readValue(key: string | null): string | null {
  if (!key) return null;
  const value = volatile.get(key);
  if (value !== undefined) return value;
  if (key.startsWith('memory:')) return null;
  try { return window.sessionStorage.getItem(key); } catch { return null; }
}

export function readWindowDraft(key: string | null): unknown {
  const raw = readValue(key);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

export function useHasWindowDraft(key: string | null) {
  return useSyncExternalStore(subscribe, () => Boolean(readValue(key)), () => false);
}

export function writeWindowDraft(key: string | null, value: object | null, openedAt: number) {
  if (!key || openedAt !== generation) return false;
  const text = value && JSON.stringify(value);
  const before = readValue(key);
  let stored = false;
  if (!key.startsWith('memory:')) {
    try {
      if (text === null) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, text);
      stored = true;
    } catch {
      // A full quota must not leave a previous version ready to reappear.
      try { window.sessionStorage.removeItem(key); } catch { /* storage disabled */ }
    }
  }
  if (!stored && text !== null) volatile.set(key, text);
  else volatile.delete(key);
  if (Boolean(before) !== Boolean(text)) subscribers.forEach(fn => fn());
  return stored;
}

export function clearWindowDrafts() {
  generation += 1;
  volatile.clear();
  try {
    const storage = window.sessionStorage;
    for (let n = storage.length - 1; n >= 0; n--) {
      const key = storage.key(n);
      if (key?.startsWith(prefix)) storage.removeItem(key);
    }
  } catch { /* an unavailable store was never required for composing */ }
  subscribers.forEach(fn => fn());
}

// Avoid synchronous storage writes per keystroke. Flush on close, refresh or
// backgrounding. A logout invalidates pending writes before React unmounts.
export function useWindowDraft(key: string | null, value: object | null, immediate = false) {
  const [openedAt] = useState(draftGeneration);
  const [volatileOnly, setVolatileOnly] = useState(false);
  const pending = useRef<(() => boolean) | null>(null);
  useLayoutEffect(() => {
    const flush = () => {
      const write = pending.current;
      pending.current = null;
      write?.();
    };
    window.addEventListener('pagehide', flush);
    const onHide = () => { if (document.hidden) flush(); };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
      flush();
    };
  }, [key]);
  useLayoutEffect(() => {
    const write = () => writeWindowDraft(key, value, openedAt);
    pending.current = write;
    const flush = () => {
      if (pending.current !== write) return;
      pending.current = null;
      setVolatileOnly(!write() && Boolean(value));
    };
    if (immediate || !value) { flush(); return; }
    const timer = window.setTimeout(flush, 160);
    return () => window.clearTimeout(timer);
  }, [key, value, immediate, openedAt]);
  return {
    volatileOnly,
    clear() {
      pending.current = null;
      writeWindowDraft(key, null, openedAt);
    },
  };
}
