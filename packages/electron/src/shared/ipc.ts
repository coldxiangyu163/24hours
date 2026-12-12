import type {
  DesktopUpdateInstallResult,
  DesktopUpdatePolicy,
  DesktopUpdateState,
  TaskAttachment,
} from '@24hours/shared';

export const IPC_CHANNELS = {
  DIALOG_PICK_DIRECTORY: 'dialog:pickDirectory',
  ATTACHMENTS_PICK_FILES: 'attachments:pickFiles',
  ATTACHMENTS_READ_CLIPBOARD: 'attachments:readClipboard',
  ATTACHMENTS_INSPECT_PATHS: 'attachments:inspectPaths',
  ATTACHMENTS_READ_BYTES: 'attachments:readBytes',
  ATTACHMENTS_GET_THUMBNAIL: 'attachments:getThumbnail',
  ATTACHMENTS_OPEN_PATH: 'attachments:openPath',
  DAEMON_GET_INFO: 'daemon:getInfo',
  DAEMON_SET_TARGET: 'daemon:setTarget',
  MACHINES_LIST: 'machines:list',
  MACHINES_DISCOVER_SSH: 'machines:discoverSsh',
  MACHINES_SAVE: 'machines:save',
  MACHINES_REMOVE: 'machines:remove',
  MACHINES_SELECT: 'machines:select',
  MACHINES_RECONNECT: 'machines:reconnect',
  MACHINES_STATE_CHANGE_EVENT: 'machines:stateChange',
  SHELL_OPEN_EXTERNAL: 'shell:openExternal',
  NOTIFY_SHOW: 'notify:show',
  APP_GET_INFO: 'app:getInfo',
  NAVIGATE_EVENT: 'app:navigate',
  NOTIFICATION_CLICK_EVENT: 'app:notificationClick',
  PREFS_GET: 'prefs:get',
  PREFS_SET: 'prefs:set',
  UPDATE_GET_STATE: 'updates:getState',
  UPDATE_CHECK: 'updates:check',
  UPDATE_SET_POLICY: 'updates:setPolicy',
  UPDATE_IGNORE: 'updates:ignore',
  UPDATE_DOWNLOAD: 'updates:download',
  UPDATE_INSTALL: 'updates:install',
  UPDATE_STATE_CHANGE_EVENT: 'updates:stateChange',
  FONTS_LIST: 'fonts:list',
  WINDOW_SET_THEME: 'window:setTheme',
  WINDOW_GET_FULLSCREEN: 'window:getFullScreen',
  WINDOW_FULLSCREEN_CHANGE_EVENT: 'window:fullScreenChange',
} as const;

export type WindowThemeMode = 'dark' | 'light';

export interface WindowThemePayload {
  theme: WindowThemeMode;
  backgroundColor?: string;
}

export type NavigateView = 'panes' | 'board' | 'patrols' | 'settings';

export interface NotificationTarget {
  workspaceId?: string;
  taskId?: string;
  paneId?: string;
  view?: string;
}

export type DesktopLocale = 'en' | 'zh-CN';

export interface DesktopPreferences {
  minimizeToTrayOnClose: boolean;
  suspendWindowInTray: boolean;
  launchAtLogin?: boolean;
  locale?: DesktopLocale;
}

export type DaemonConnectionMode = 'embedded' | 'attached' | 'remote';

export interface DaemonTargetConfig {
  mode: 'local' | 'remote';
  url?: string;
  authToken?: string;
  host?: string;
  port?: number;
}

export interface DaemonInfo {
  url: string;
  mode: DaemonConnectionMode;
  embedded: boolean;
  connected: boolean;
  authToken?: string;
  dataDir: string;
  dbPath: string;
  cliEntryPath?: string;
  error?: string;
}

export const LOCAL_MACHINE_ID = 'local';

export type MachineKind = 'local' | 'ssh' | 'http';

export interface LocalMachineProfile {
  id: typeof LOCAL_MACHINE_ID;
  name: string;
  kind: 'local';
  host?: string;
  port?: number;
  authToken?: string;
}

export interface SshMachineProfile {
  id: string;
  name: string;
  kind: 'ssh';
  sshTarget: string;
  sshPort?: number;
  remotePort: number;
  authToken?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface HttpMachineProfile {
  id: string;
  name: string;
  kind: 'http';
  url: string;
  authToken?: string;
  createdAt?: number;
  updatedAt?: number;
}

export type MachineProfile = LocalMachineProfile | SshMachineProfile | HttpMachineProfile;

export type SaveMachineInput =
  | {
      id?: string;
      name: string;
      kind: 'ssh';
      sshTarget: string;
      sshPort?: number;
      remotePort?: number;
      authToken?: string;
    }
  | {
      id?: string;
      name: string;
      kind: 'http';
      url: string;
      authToken?: string;
    };

export type MachineConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export type MachineErrorCode =
  | 'ssh_failed'
  | 'remote_daemon_unreachable'
  | 'auth_failed'
  | 'ssh_missing'
  | 'unknown';

export interface MachineRuntimeState {
  selectionEpoch?: number;
  machineId: string;
  status: MachineConnectionStatus;
  resolvedUrl?: string;
  errorCode?: MachineErrorCode;
  errorMessage?: string;
  reconnectAttempt: number;
  readonly envOverride?: boolean;
}

export interface SshConfigHostCandidate {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
}

export interface MachinesListResult {
  activeMachineId: string;
  machines: MachineProfile[];
  runtime: MachineRuntimeState;
}

export interface SshDiscoveryResult {
  sshAvailable: boolean;
  sshPath?: string;
  configPath: string;
  candidates: SshConfigHostCandidate[];
}

export interface SaveMachineResult {
  machine: MachineProfile;
  machines: MachineProfile[];
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo?: DaemonInfo;
}

export interface RemoveMachineResult {
  removedId: string;
  machines: MachineProfile[];
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonInfo;
}

export interface SelectMachineResult {
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonInfo;
}

export interface MachineStateChangeEvent {
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonInfo;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  userDataDir: string;
  configPath: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
}

export interface PickDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface PickAttachmentsOptions {
  title?: string;
  defaultPath?: string;
}

export interface AttachmentThumbnailResult {
  exists: boolean;
  dataUrl: string | null;
}

export interface OpenAttachmentOptions {
  revealInFolder?: boolean;
}

export interface OpenAttachmentResult {
  ok: boolean;
  error?: string;
}

export type ReadAttachmentBytesErrorCode =
  | 'EMPTY_PATH'
  | 'NOT_FOUND'
  | 'NOT_FILE'
  | 'TOO_LARGE'
  | 'READ_ERROR';

export interface ReadAttachmentBytesResult {
  ok: boolean;
  bytes?: Uint8Array;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  error?: string;
  code?: ReadAttachmentBytesErrorCode;
}

export interface TwentyFourHoursBridge {
  readonly daemonUrl: string;
  readonly authToken: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly version: string;
  readonly isElectron: true;
  readonly versions: {
    electron: string;
    chrome: string;
    node: string;
  };
  getDaemonUrl(): string;
  pickDirectory(options?: PickDirectoryOptions): Promise<string | null>;
  pickAttachments(options?: PickAttachmentsOptions): Promise<TaskAttachment[]>;
  readClipboardAttachments(): Promise<TaskAttachment[]>;
  inspectAttachmentPaths(paths: string[]): Promise<TaskAttachment[]>;
  readAttachmentBytes(filePath: string): Promise<ReadAttachmentBytesResult>;
  getAttachmentThumbnail(filePath: string): Promise<AttachmentThumbnailResult>;
  openAttachmentPath(
    filePath: string,
    options?: OpenAttachmentOptions,
  ): Promise<OpenAttachmentResult>;
  getPathForFile(file: File): string;
  getDaemonInfo(): Promise<DaemonInfo>;
  setDaemonTarget(config: DaemonTargetConfig): Promise<DaemonInfo>;
  listMachines(): Promise<MachinesListResult>;
  discoverSshHosts(): Promise<SshDiscoveryResult>;
  saveMachine(input: SaveMachineInput): Promise<SaveMachineResult>;
  removeMachine(machineId: string): Promise<RemoveMachineResult>;
  selectMachine(machineId: string): Promise<SelectMachineResult>;
  reconnectMachine(): Promise<SelectMachineResult>;
  onMachineStateChange(callback: (event: MachineStateChangeEvent) => void): () => void;
  openExternal(url: string): Promise<boolean>;
  showNotification(title: string, body: string, target?: NotificationTarget): Promise<void>;
  onNotificationClick(callback: (target: NotificationTarget) => void): () => void;
  getDesktopPreferences(): Promise<DesktopPreferences>;
  setDesktopPreferences(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences>;
  getUpdateState(): Promise<DesktopUpdateState>;
  onUpdateStateChange(callback: (state: DesktopUpdateState) => void): () => void;
  checkForUpdates(): Promise<DesktopUpdateState>;
  setUpdatePolicy(policy: DesktopUpdatePolicy): Promise<DesktopUpdateState>;
  ignoreUpdate(version: string): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  installUpdate(force?: boolean): Promise<DesktopUpdateInstallResult>;
  listSystemFonts(): Promise<string[]>;
  getAppInfo(): Promise<AppInfo>;
  onNavigate(callback: (view: NavigateView) => void): () => void;
  setWindowTheme(payload: WindowThemePayload): Promise<void>;
  getWindowFullScreen(): Promise<boolean>;
  onFullScreenChange(callback: (isFullScreen: boolean) => void): () => void;
}
