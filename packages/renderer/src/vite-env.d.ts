/// <reference types="vite/client" />

export type NavViewId = 'panes' | 'board' | 'patrols' | 'settings';

export interface DaemonTargetConfig {
  mode: 'local' | 'remote';
  url?: string;
  authToken?: string;
  host?: string;
  port?: number;
}

export interface DaemonBridgeInfo {
  daemonUrl?: string;
  url?: string;
  authToken?: string;
  mode?: 'embedded' | 'attached' | 'remote';
  embedded?: boolean;
  connected?: boolean;
}

export interface TwentyFourHoursBridge {
  isElectron?: boolean;
  daemonUrl?: string;
  authToken?: string;
  version?: string;
  platform: string;
  versions?: {
    electron: string;
    chrome: string;
    node: string;
  };
  getDaemonUrl?: () => string;
  pickDirectory?: () => Promise<string | null>;
  getDaemonInfo?: () => Promise<DaemonBridgeInfo>;
  setDaemonTarget?: (config: DaemonTargetConfig) => Promise<DaemonBridgeInfo | { ok: boolean }>;
  openExternal?: (url: string) => Promise<void> | void;
  showNotification?: (title: string, body: string) => Promise<void> | void;
  onNavigate?: (cb: (view: string) => void) => () => void;
}

declare global {
  interface Window {
    twentyFourHours?: TwentyFourHoursBridge;
  }
}
