import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { APP_VERSION, DEFAULT_DAEMON_URL, HOOK_ENV_VARS } from '@24hours/shared';
import {
  IPC_CHANNELS,
  type AppInfo,
  type DaemonInfo,
  type DaemonTargetConfig,
  type NavigateView,
  type PickDirectoryOptions,
  type TwentyFourHoursBridge,
} from '../shared/ipc.js';

let currentDaemonUrl = (
  process.env.TWENTYFOUR_API_URL ||
  process.env[HOOK_ENV_VARS.DAEMON_URL] ||
  DEFAULT_DAEMON_URL
).replace(/\/+$/, '');

const initialAuthToken = process.env.TWENTYFOUR_AUTH_TOKEN?.trim() || undefined;

const bridge: TwentyFourHoursBridge = {
  daemonUrl: currentDaemonUrl,
  authToken: initialAuthToken,
  platform: process.platform,
  version: APP_VERSION,
  isElectron: true,
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
  },

  getDaemonUrl(): string {
    return currentDaemonUrl;
  },

  pickDirectory(options?: PickDirectoryOptions): Promise<string | null> {
    return ipcRenderer.invoke(IPC_CHANNELS.DIALOG_PICK_DIRECTORY, options);
  },

  async getDaemonInfo(): Promise<DaemonInfo> {
    const info = (await ipcRenderer.invoke(IPC_CHANNELS.DAEMON_GET_INFO)) as DaemonInfo;
    if (info?.url) {
      currentDaemonUrl = info.url;
    }
    return info;
  },

  async setDaemonTarget(config: DaemonTargetConfig): Promise<DaemonInfo> {
    const info = (await ipcRenderer.invoke(IPC_CHANNELS.DAEMON_SET_TARGET, config)) as DaemonInfo;
    if (info?.url) {
      currentDaemonUrl = info.url;
    }
    return info;
  },

  openExternal(url: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, url);
  },

  showNotification(title: string, body: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC_CHANNELS.NOTIFY_SHOW, title, body);
  },

  getAppInfo(): Promise<AppInfo> {
    return ipcRenderer.invoke(IPC_CHANNELS.APP_GET_INFO);
  },

  onNavigate(callback: (view: NavigateView) => void): () => void {
    const listener = (_event: IpcRendererEvent, view: NavigateView) => {
      callback(view);
    };
    ipcRenderer.on(IPC_CHANNELS.NAVIGATE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.NAVIGATE_EVENT, listener);
    };
  },
};

contextBridge.exposeInMainWorld('twentyFourHours', bridge);
