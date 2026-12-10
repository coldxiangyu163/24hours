/// <reference types="vite/client" />
import type {
  DesktopUpdateInstallResult,
  DesktopUpdatePolicy,
  DesktopUpdateState,
  TaskAttachment,
} from '@24hours/shared';

// 巡检是设置里的页签（SettingsTabId 'patrols'），不是独立视图；通知、托盘发来的 'patrols' 由 openPatrols 转过去
export type NavViewId = 'panes' | 'board' | 'settings';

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
  dataDir?: string;
  dbPath?: string;
  cliEntryPath?: string;
  error?: string;
}

export type MachineKind = 'local' | 'ssh' | 'http';

export interface LocalMachineProfile {
  id: 'local';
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
  daemonInfo?: DaemonBridgeInfo;
}

export interface RemoveMachineResult {
  removedId: string;
  machines: MachineProfile[];
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonBridgeInfo;
}

export interface SelectMachineResult {
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonBridgeInfo;
}

export interface MachineStateChangeEvent {
  activeMachineId: string;
  runtime: MachineRuntimeState;
  daemonInfo: DaemonBridgeInfo;
}

export interface NotificationTarget {
  workspaceId?: string;
  taskId?: string;
  paneId?: string;
  view?: string;
}

export type DesktopLocale = 'en' | 'zh-CN';

export interface DesktopPreferences {
  minimizeToTrayOnClose: boolean;
  suspendWindowInTray?: boolean;
  launchAtLogin?: boolean;
  locale?: DesktopLocale;
}

export interface AttachmentThumbnailResult {
  exists: boolean;
  dataUrl: string | null;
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

export type WindowThemeMode = 'dark' | 'light';

export interface WindowThemePayload {
  theme: WindowThemeMode;
  backgroundColor?: string;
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
  pickAttachments?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<TaskAttachment[]>;
  readClipboardAttachments?: () => Promise<TaskAttachment[]>;
  inspectAttachmentPaths?: (paths: string[]) => Promise<TaskAttachment[]>;
  readAttachmentBytes?: (filePath: string) => Promise<ReadAttachmentBytesResult>;
  getAttachmentThumbnail?: (filePath: string) => Promise<AttachmentThumbnailResult>;
  openAttachmentPath?: (
    filePath: string,
    options?: { revealInFolder?: boolean },
  ) => Promise<{ ok: boolean; error?: string }>;
  getPathForFile?: (file: File) => string;
  getDaemonInfo?: () => Promise<DaemonBridgeInfo>;
  setDaemonTarget?: (config: DaemonTargetConfig) => Promise<DaemonBridgeInfo | { ok: boolean }>;
  listMachines?: () => Promise<MachinesListResult>;
  discoverSshHosts?: () => Promise<SshDiscoveryResult>;
  saveMachine?: (input: SaveMachineInput) => Promise<SaveMachineResult>;
  removeMachine?: (machineId: string) => Promise<RemoveMachineResult>;
  selectMachine?: (machineId: string) => Promise<SelectMachineResult>;
  reconnectMachine?: () => Promise<SelectMachineResult>;
  onMachineStateChange?: (cb: (event: MachineStateChangeEvent) => void) => () => void;
  openExternal?: (url: string) => Promise<void> | void;
  showNotification?: (
    title: string,
    body: string,
    target?: NotificationTarget,
  ) => Promise<void> | void;
  onNotificationClick?: (cb: (target: NotificationTarget) => void) => () => void;
  getDesktopPreferences?: () => Promise<DesktopPreferences>;
  setDesktopPreferences?: (patch: {
    minimizeToTrayOnClose?: boolean;
    suspendWindowInTray?: boolean;
    launchAtLogin?: boolean;
    locale?: DesktopLocale;
  }) => Promise<DesktopPreferences>;
  getUpdateState?: () => Promise<DesktopUpdateState>;
  onUpdateStateChange?: (cb: (state: DesktopUpdateState) => void) => () => void;
  checkForUpdates?: () => Promise<DesktopUpdateState>;
  setUpdatePolicy?: (policy: DesktopUpdatePolicy) => Promise<DesktopUpdateState>;
  ignoreUpdate?: (version: string) => Promise<DesktopUpdateState>;
  downloadUpdate?: () => Promise<DesktopUpdateState>;
  installUpdate?: (force?: boolean) => Promise<DesktopUpdateInstallResult>;
  listSystemFonts?: () => Promise<string[]>;
  onNavigate?: (cb: (view: string) => void) => () => void;
  setWindowTheme?: (payload: WindowThemePayload) => Promise<void> | void;
  getWindowFullScreen?: () => Promise<boolean>;
  onFullScreenChange?: (cb: (isFullScreen: boolean) => void) => () => void;
}

declare global {
  interface Window {
    twentyFourHours?: TwentyFourHoursBridge;
  }
}
