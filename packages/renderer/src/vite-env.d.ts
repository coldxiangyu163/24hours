/// <reference types="vite/client" />
import type { TaskAttachment } from '@24hours/shared';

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
