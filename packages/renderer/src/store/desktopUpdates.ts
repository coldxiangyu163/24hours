import { useSyncExternalStore } from 'react';
import type { DesktopUpdatePolicy, DesktopUpdateState } from '@24hours/shared';
import type { TwentyFourHoursBridge } from '../vite-env';

type UpdateAction = 'check' | 'policy' | 'ignore' | 'download' | 'install';

interface UpdateSnapshot {
  state: DesktopUpdateState | null;
  pendingAction: UpdateAction | null;
  error: string | null;
}

interface UpdateConnection {
  bridge: TwentyFourHoursBridge;
  revision: number;
  unsubscribe?: () => void;
}

const emptySnapshot: UpdateSnapshot = { state: null, pendingAction: null, error: null };
let snapshot = emptySnapshot;
let connection: UpdateConnection | null = null;
const listeners = new Set<() => void>();

function publish(patch: Partial<UpdateSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

async function readInitialState(
  current: UpdateConnection,
  read: () => Promise<DesktopUpdateState>,
  revision: number,
) {
  try {
    const state = await read();
    if (connection === current && current.revision === revision) publish({ state, error: null });
  } catch (error) {
    if (connection === current && current.revision === revision) {
      publish({ error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const bridge = window.twentyFourHours;
    const read = bridge?.getUpdateState;
    if (bridge && read) {
      const current: UpdateConnection = { bridge, revision: 0 };
      connection = current;
      const revision = current.revision;
      // Subscribe before the initial read so an in-flight snapshot cannot replace a newer event.
      current.unsubscribe = bridge.onUpdateStateChange?.((state) => {
        if (connection !== current) return;
        current.revision += 1;
        publish({ state, error: null });
      });
      void readInitialState(current, read, revision);
    }
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      const current = connection;
      connection = null;
      current?.unsubscribe?.();
      snapshot = emptySnapshot;
    }
  };
}

async function runAction<T>(
  action: UpdateAction,
  invoke: (bridge: TwentyFourHoursBridge) => Promise<T> | undefined,
  applyResult: (result: T, noNewerState: boolean) => void,
): Promise<T | undefined> {
  const current = connection;
  if (!current || snapshot.pendingAction) return;
  const revision = ++current.revision;
  publish({ pendingAction: action, error: null });
  try {
    const result = await invoke(current.bridge);
    if (connection !== current || result === undefined) return;
    applyResult(result, current.revision === revision);
    return result;
  } catch (error) {
    if (connection === current) {
      publish({ error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    if (connection === current) publish({ pendingAction: null });
  }
}

function runStateAction(
  action: UpdateAction,
  invoke: (bridge: TwentyFourHoursBridge) => Promise<DesktopUpdateState> | undefined,
) {
  return runAction(action, invoke, (state, noNewerState) => {
    // The main process broadcasts every transition, including completion. Prefer a
    // broadcast received during the request to avoid restoring an older snapshot.
    if (noNewerState) publish({ state });
  });
}

const checkForUpdates = () => runStateAction('check', (bridge) => bridge.checkForUpdates?.());
const setUpdatePolicy = (policy: DesktopUpdatePolicy) =>
  runStateAction('policy', (bridge) => bridge.setUpdatePolicy?.(policy));
const ignoreUpdate = (version: string) => runStateAction('ignore', (bridge) => bridge.ignoreUpdate?.(version));
const downloadUpdate = () => runStateAction('download', (bridge) => bridge.downloadUpdate?.());
const installUpdate = (force = false) =>
  runAction('install', (bridge) => bridge.installUpdate?.(force), (result, noNewerState) => {
    if (result.status === 'blocked') {
      publish({ error: result.error });
    } else if (result.status === 'started' && noNewerState && snapshot.state) {
      publish({ state: { ...snapshot.state, status: 'installing', error: undefined } });
    }
  });

const getSnapshot = () => snapshot;
const getServerSnapshot = () => emptySnapshot;

/** Shared by the shell and General settings; only one bridge subscription is kept alive. */
export function useDesktopUpdates() {
  const current = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const bridge = typeof window === 'undefined' ? undefined : window.twentyFourHours;
  return {
    ...current,
    supported: Boolean(bridge?.getUpdateState),
    checkForUpdates: bridge?.checkForUpdates ? checkForUpdates : undefined,
    setUpdatePolicy: bridge?.setUpdatePolicy ? setUpdatePolicy : undefined,
    ignoreUpdate: bridge?.ignoreUpdate ? ignoreUpdate : undefined,
    downloadUpdate: bridge?.downloadUpdate ? downloadUpdate : undefined,
    installUpdate: bridge?.installUpdate ? installUpdate : undefined,
  };
}
