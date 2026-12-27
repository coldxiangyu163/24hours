import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { WINDOW_DRAFT_PREFIX as prefix } from '@24hours/shared';
import { isHostedWebOrigin, resolveWorkspaceOrderTargetKey } from './storagePrefs';
import type { AppState } from './types';

// Draft text belongs to this window. Keep it out of long-lived preferences,
// workspace snapshots and cross-tab notifications.
const volatile = new Map<string, string>();
const subscribers = new Set<() => void>();
const cancelPending = new Map<string, () => void>();
let generation = 0;
let presenceVersion = 0;

function announcePresence() {
  presenceVersion++;
  subscribers.forEach(fn => fn());
}

type Context = Pick<AppState, 'daemonUrl' | 'activeMachineId' | 'activeWorkspace' | 'webAuthSession' | 'webSessionExit'>;

export function draftKey(state: Context, kind = 'new-task', workspaceId = state.activeWorkspace?.id): string | null {
  if (!workspaceId || state.webSessionExit || typeof window === 'undefined') return null;
  const hosted = !window.twentyFourHours && isHostedWebOrigin(window.location);
  const session = state.webAuthSession;
  const initialScope = hosted && !session && typeof document !== 'undefined'
    ? document.querySelector<HTMLMetaElement>('meta[name="24hours-draft-scope"]')?.content : undefined;
  const scope = hosted ? initialScope ?? (session?.authRequired ? session.draftScope : 'anonymous') : undefined;
  const temporary = hosted && (!scope || (!session && !initialScope));
  const host = resolveWorkspaceOrderTargetKey(state);
  return (temporary ? 'memory:' : '') + prefix + JSON.stringify([scope, host, workspaceId, kind]);
}

export function draftGeneration() {
  return generation;
}

export function detailDraftKey(state: Context, task: { workspaceId: string; id: string }) {
  const scope = draftKey(state, 'detail', task.workspaceId);
  return scope ? scope + '/' + task.id : null;
}

export function removeDetailDraft(state: Context, workspaceId: string, id: string) {
  const key = detailDraftKey(state, { workspaceId, id });
  if (!key) return;
  // A deletion can arrive between a keystroke and its debounced write.
  // Unmounting the old drawer must not recreate the removed draft.
  cancelPending.get(key)?.();
  if (readValue(key)) writeWindowDraft(key, null, generation);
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

// Enumerate keys only on add/remove. The command palette must never
// read, index or display the contents of a private draft.
export function useWindowDraftKeys() {
  const version = useSyncExternalStore(subscribe, () => presenceVersion, () => 0);
  return useMemo(() => {
    const keys = new Set(volatile.keys());
    try {
      const storage = window.sessionStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix)) keys.add(key);
      }
    } catch { /* memory-only mode */ }
    return keys;
  }, [version]);
}

export function useDetailDraftIds(scope: string | null) {
  const keys = useWindowDraftKeys();
  return useMemo(() => {
    const ids = new Set<string>();
    const start = scope && scope + '/';
    if (start) for (const key of keys) if (key.startsWith(start)) ids.add(key.slice(start.length));
    return ids;
  }, [scope, keys]);
}

export function taskDraftKeys(keys: ReadonlySet<string>, scope: string | null) {
  if (!scope) return [];
  const extra = scope + '/draft_';
  return [...keys].filter(key => key === scope || key.startsWith(extra));
}

export function useTaskDraftKeys(scope: string | null) {
  const keys = useWindowDraftKeys();
  return useMemo(() => taskDraftKeys(keys, scope), [keys, scope]);
}

export function isVolatileDraft(key: string) {
  return volatile.has(key);
}

export function listWorkspaceDrafts(
  state: Context, workspaces: readonly { id: string; name: string }[], keys: ReadonlySet<string>,
) {
  const result: { workspaceId: string; name: string; key: string; taskId?: string; count?: number }[] = [];
  if (!keys.size) return result;
  const scopes = new Map<string, { id: string; name: string }>();
  for (const workspace of workspaces) {
    const key = draftKey(state, 'new-task', workspace.id);
    const count = taskDraftKeys(keys, key).length;
    if (key && count) result.push({ workspaceId: workspace.id, name: workspace.name, key, count });
    const scope = draftKey(state, 'detail', workspace.id);
    if (scope) scopes.set(scope, workspace);
  }
  for (const key of keys) {
    const end = key.lastIndexOf('/');
    const workspace = scopes.get(key.slice(0, end));
    const taskId = key.slice(end + 1);
    if (workspace && taskId) result.push({ workspaceId: workspace.id, name: workspace.name, key, taskId });
  }
  return result;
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
  if (Boolean(before) !== Boolean(text)) announcePresence();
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
  announcePresence();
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
    const cancel = () => { pending.current = null; };
    if (key) cancelPending.set(key, cancel);
    window.addEventListener('pagehide', flush);
    const onHide = () => { if (document.hidden) flush(); };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      if (key && cancelPending.get(key) === cancel) cancelPending.delete(key);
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
    flush() {
      const write = pending.current;
      pending.current = null;
      write?.();
    },
    clear() {
      pending.current = null;
      writeWindowDraft(key, null, openedAt);
    },
  };
}
