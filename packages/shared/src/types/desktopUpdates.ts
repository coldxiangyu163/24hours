export type DesktopUpdatePolicy = 'notify' | 'off';

export type DesktopUpdateSource = 'source' | 'appimage' | 'deb' | 'nsis' | 'zip' | 'macos' | 'other';

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface DesktopUpdateRelease {
  version: string;
  url: string;
}

export interface DesktopUpdateState {
  currentVersion: string;
  source: DesktopUpdateSource;
  canAutoUpdate: boolean;
  policy: DesktopUpdatePolicy;
  ignoredVersion?: string;
  status: DesktopUpdateStatus;
  release?: DesktopUpdateRelease;
  progress?: number;
  error?: string;
  upgradeCommand?: string;
  postInstallCommand?: string;
}

export interface DesktopUpdateWorkingPane {
  workspaceId: string;
  workspaceName: string;
  paneId: string;
  paneName: string;
}

export type DesktopUpdateInstallResult =
  | { status: 'started' }
  | {
      status: 'confirmation-required';
      panes: DesktopUpdateWorkingPane[];
      probeError?: string;
    }
  | { status: 'blocked'; error: string };
