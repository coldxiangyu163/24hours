import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  APP_VERSION,
  DEFAULT_DAEMON_URL,
  HOOK_ENV_VARS,
  type DesktopUpdateInstallResult,
  type DesktopUpdatePolicy,
  type DesktopUpdateState,
  type TaskAttachment,
} from '@24hours/shared';
import {
  IPC_CHANNELS,
  type AppInfo,
  type AttachmentThumbnailResult,
  type DaemonInfo,
  type DaemonTargetConfig,
  type DesktopPreferences,
  type MachineStateChangeEvent,
  type MachinesListResult,
  type NavigateView,
  type NotificationTarget,
  type OpenAttachmentOptions,
  type OpenAttachmentResult,
  type PickAttachmentsOptions,
  type PickDirectoryOptions,
  type ReadAttachmentBytesResult,
  type RemoveMachineResult,
  type SaveMachineInput,
  type SaveMachineResult,
  type SelectMachineResult,
  type SshDiscoveryResult,
  type TwentyFourHoursBridge,
  type WindowThemePayload,
} from '../shared/ipc.js';

let currentDaemonUrl = (
  process.env.TWENTYFOUR_API_URL ||
  process.env[HOOK_ENV_VARS.DAEMON_URL] ||
  DEFAULT_DAEMON_URL
).replace(/\/+$/, '');

const initialAuthToken = process.env.TWENTYFOUR_AUTH_TOKEN?.trim() || undefined;

function syncCurrentDaemonUrl(url: string | undefined): void {
  const trimmed = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
  if (trimmed) {
    currentDaemonUrl = trimmed;
  }
}

// Keep preload's cached daemon URL synced whenever main pushes a machine switch or SSH tunnel port change.
ipcRenderer.on(
  IPC_CHANNELS.MACHINES_STATE_CHANGE_EVENT,
  (_event: IpcRendererEvent, payload: MachineStateChangeEvent) => {
    syncCurrentDaemonUrl(payload?.daemonInfo?.url ?? payload?.runtime?.resolvedUrl);
  },
);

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

  pickAttachments(options?: PickAttachmentsOptions): Promise<TaskAttachment[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_PICK_FILES, options);
  },

  readClipboardAttachments(): Promise<TaskAttachment[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_READ_CLIPBOARD);
  },

  inspectAttachmentPaths(paths: string[]): Promise<TaskAttachment[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_INSPECT_PATHS, paths);
  },

  readAttachmentBytes(filePath: string): Promise<ReadAttachmentBytesResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_READ_BYTES, filePath);
  },

  getAttachmentThumbnail(filePath: string): Promise<AttachmentThumbnailResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_GET_THUMBNAIL, filePath);
  },

  openAttachmentPath(
    filePath: string,
    options?: OpenAttachmentOptions,
  ): Promise<OpenAttachmentResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENTS_OPEN_PATH, filePath, options);
  },

  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },

  async getDaemonInfo(): Promise<DaemonInfo> {
    const info = (await ipcRenderer.invoke(IPC_CHANNELS.DAEMON_GET_INFO)) as DaemonInfo;
    syncCurrentDaemonUrl(info?.url);
    return info;
  },

  async setDaemonTarget(config: DaemonTargetConfig): Promise<DaemonInfo> {
    const info = (await ipcRenderer.invoke(IPC_CHANNELS.DAEMON_SET_TARGET, config)) as DaemonInfo;
    syncCurrentDaemonUrl(info?.url);
    return info;
  },

  async listMachines(): Promise<MachinesListResult> {
    const result = (await ipcRenderer.invoke(IPC_CHANNELS.MACHINES_LIST)) as MachinesListResult;
    syncCurrentDaemonUrl(result?.runtime?.resolvedUrl);
    return result;
  },

  discoverSshHosts(): Promise<SshDiscoveryResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.MACHINES_DISCOVER_SSH);
  },

  async saveMachine(input: SaveMachineInput): Promise<SaveMachineResult> {
    const result = (await ipcRenderer.invoke(
      IPC_CHANNELS.MACHINES_SAVE,
      input,
    )) as SaveMachineResult;
    syncCurrentDaemonUrl(result?.daemonInfo?.url ?? result?.runtime?.resolvedUrl);
    return result;
  },

  async removeMachine(machineId: string): Promise<RemoveMachineResult> {
    const result = (await ipcRenderer.invoke(
      IPC_CHANNELS.MACHINES_REMOVE,
      machineId,
    )) as RemoveMachineResult;
    syncCurrentDaemonUrl(result?.daemonInfo?.url ?? result?.runtime?.resolvedUrl);
    return result;
  },

  async selectMachine(machineId: string): Promise<SelectMachineResult> {
    const result = (await ipcRenderer.invoke(
      IPC_CHANNELS.MACHINES_SELECT,
      machineId,
    )) as SelectMachineResult;
    syncCurrentDaemonUrl(result?.daemonInfo?.url ?? result?.runtime?.resolvedUrl);
    return result;
  },

  async reconnectMachine(): Promise<SelectMachineResult> {
    const result = (await ipcRenderer.invoke(
      IPC_CHANNELS.MACHINES_RECONNECT,
    )) as SelectMachineResult;
    syncCurrentDaemonUrl(result?.daemonInfo?.url ?? result?.runtime?.resolvedUrl);
    return result;
  },

  onMachineStateChange(callback: (event: MachineStateChangeEvent) => void): () => void {
    const listener = (_event: IpcRendererEvent, payload: MachineStateChangeEvent) => {
      syncCurrentDaemonUrl(payload?.daemonInfo?.url ?? payload?.runtime?.resolvedUrl);
      callback(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.MACHINES_STATE_CHANGE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.MACHINES_STATE_CHANGE_EVENT, listener);
    };
  },

  openExternal(url: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, url);
  },

  async showNotification(
    title: string,
    body: string,
    target?: NotificationTarget,
  ): Promise<void> {
    await ipcRenderer.invoke(IPC_CHANNELS.NOTIFY_SHOW, title, body, target);
  },

  onNotificationClick(callback: (target: NotificationTarget) => void): () => void {
    const listener = (_event: IpcRendererEvent, target: NotificationTarget) => {
      callback(target);
    };
    ipcRenderer.on(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, listener);
    };
  },

  getDesktopPreferences(): Promise<DesktopPreferences> {
    return ipcRenderer.invoke(IPC_CHANNELS.PREFS_GET);
  },

  setDesktopPreferences(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences> {
    const payload: Partial<DesktopPreferences> = {};
    if (patch && typeof patch.minimizeToTrayOnClose === 'boolean') {
      payload.minimizeToTrayOnClose = patch.minimizeToTrayOnClose;
    }
    if (patch && typeof patch.suspendWindowInTray === 'boolean') {
      payload.suspendWindowInTray = patch.suspendWindowInTray;
    }
    if (patch && typeof patch.launchAtLogin === 'boolean') {
      payload.launchAtLogin = patch.launchAtLogin;
    }
    if (patch && (patch.locale === 'en' || patch.locale === 'zh-CN')) {
      payload.locale = patch.locale;
    }
    return ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET, payload);
  },

  getUpdateState(): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATE);
  },

  onUpdateStateChange(callback: (state: DesktopUpdateState) => void): () => void {
    const listener = (_event: IpcRendererEvent, state: DesktopUpdateState) => callback(state);
    ipcRenderer.on(IPC_CHANNELS.UPDATE_STATE_CHANGE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATE_CHANGE_EVENT, listener);
    };
  },

  checkForUpdates(): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK);
  },

  setUpdatePolicy(policy: DesktopUpdatePolicy): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SET_POLICY, policy);
  },

  ignoreUpdate(version: string): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_IGNORE, version);
  },

  downloadUpdate(): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DOWNLOAD);
  },

  installUpdate(force = false): Promise<DesktopUpdateInstallResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL, force === true);
  },

  listSystemFonts(): Promise<string[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.FONTS_LIST);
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

  async setWindowTheme(payload: WindowThemePayload): Promise<void> {
    if (!payload || (payload.theme !== 'dark' && payload.theme !== 'light')) {
      return;
    }
    const sanitized: WindowThemePayload = {
      theme: payload.theme,
      ...(typeof payload.backgroundColor === 'string' && payload.backgroundColor.trim()
        ? { backgroundColor: payload.backgroundColor.trim() }
        : {}),
    };
    await ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_THEME, sanitized);
  },

  async getWindowFullScreen(): Promise<boolean> {
    const value = await ipcRenderer.invoke(IPC_CHANNELS.WINDOW_GET_FULLSCREEN);
    return Boolean(value);
  },

  onFullScreenChange(callback: (isFullScreen: boolean) => void): () => void {
    const listener = (_event: IpcRendererEvent, isFullScreen: unknown) => {
      callback(Boolean(isFullScreen));
    };
    ipcRenderer.on(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, listener);
    };
  },
};

contextBridge.exposeInMainWorld('twentyFourHours', bridge);
