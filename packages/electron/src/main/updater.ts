import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import semver from 'semver';
import type { AppUpdater } from 'electron-updater';
import {
  API_ROUTES,
  type DesktopUpdateInstallResult,
  type DesktopUpdatePolicy,
  type DesktopUpdateRelease,
  type DesktopUpdateState,
  type DesktopUpdateWorkingPane,
  type ListPanesResponse,
  type ListWorkspacesResponse,
} from '@24hours/shared';

const RELEASE_REPO = 'coldxiangyu163/24hours';
const LATEST_RELEASE_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
const RELEASE_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases/tag/`;
const INSTALL_SCRIPT_URL = `https://raw.githubusercontent.com/${RELEASE_REPO}/main/scripts/install.sh`;
const INSTALL_PS1_URL = `https://raw.githubusercontent.com/${RELEASE_REPO}/main/scripts/install.ps1`;
const BACKGROUND_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const RELEASE_REQUEST_TIMEOUT_MS = 10_000;
const PANE_PROBE_TIMEOUT_MS = 5_000;

type UpdateCapability = Pick<
  DesktopUpdateState,
  'source' | 'canAutoUpdate' | 'upgradeCommand' | 'postInstallCommand'
>;

export function detectDesktopUpdateCapability(
  environment: {
    isPackaged: boolean;
    platform: NodeJS.Platform;
    resourcesPath: string;
    executablePath: string;
    env: NodeJS.ProcessEnv;
  },
  fileExists: (path: string) => boolean = existsSync,
): UpdateCapability {
  if (!environment.isPackaged) {
    return {
      source: 'source',
      canAutoUpdate: false,
      upgradeCommand: 'git pull --ff-only && pnpm install --frozen-lockfile && pnpm build',
    };
  }
  const updateConfigPath = join(environment.resourcesPath, 'app-update.yml');
  if (environment.platform === 'linux') {
    const appImage = Boolean(environment.env.APPIMAGE?.trim());
    const format = appImage ? 'appimage' : 'deb';
    return {
      source: format,
      canAutoUpdate: appImage && fileExists(updateConfigPath),
      upgradeCommand: `curl -fsSL ${INSTALL_SCRIPT_URL} | bash -s -- --format ${format}`,
    };
  }
  if (environment.platform === 'win32') {
    // NSIS and zip share the packaged resources directory. Only NSIS creates an uninstaller.
    const nsis =
      !environment.env.PORTABLE_EXECUTABLE_FILE &&
      !environment.env.PORTABLE_EXECUTABLE_DIR &&
      fileExists(join(dirname(environment.executablePath), 'Uninstall 24hours.exe'));
    return {
      source: nsis ? 'nsis' : 'zip',
      canAutoUpdate: nsis && fileExists(updateConfigPath),
      upgradeCommand: `& ([scriptblock]::Create((irm '${INSTALL_PS1_URL}'))) -Format ${nsis ? 'nsis' : 'zip'}`,
    };
  }
  if (environment.platform === 'darwin') {
    return {
      source: 'macos',
      canAutoUpdate: false,
      upgradeCommand: `curl -fsSL ${INSTALL_SCRIPT_URL} | bash -s -- --format dmg`,
      postInstallCommand: 'xattr -cr "/Applications/24hours.app"',
    };
  }
  return { source: 'other', canAutoUpdate: false };
}

export async function listLocalWorkingPanes(
  target: { url: string; authToken?: string },
  request: typeof fetch = fetch,
): Promise<DesktopUpdateWorkingPane[]> {
  const baseUrl = target.url.replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (target.authToken) headers.Authorization = `Bearer ${target.authToken}`;
  const signal = AbortSignal.timeout(PANE_PROBE_TIMEOUT_MS);
  const get = async <T>(path: string): Promise<T> => {
    const response = await request(`${baseUrl}${path}`, { headers, signal, redirect: 'error' });
    if (!response.ok) throw new Error(`Local pane check failed (HTTP ${response.status}).`);
    return (await response.json()) as T;
  };
  const result = await get<ListWorkspacesResponse>(API_ROUTES.WORKSPACES);
  if (!Array.isArray(result.workspaces)) throw new Error('Invalid local workspace response.');

  const working: DesktopUpdateWorkingPane[] = [];
  for (const workspace of result.workspaces) {
    const panes = result.summaries?.[workspace.id]?.panes ??
      (await get<ListPanesResponse>(API_ROUTES.panes(workspace.id))).panes;
    if (!Array.isArray(panes)) throw new Error('Invalid local pane response.');
    for (const pane of panes) {
      if (pane.status === 'working') {
        working.push({
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          paneId: pane.paneId,
          paneName: pane.name,
        });
      }
    }
  }
  return working;
}

type NativeUpdater = Pick<
  AppUpdater,
  | 'autoDownload'
  | 'autoInstallOnAppQuit'
  | 'autoRunAppAfterInstall'
  | 'allowPrerelease'
  | 'allowDowngrade'
  | 'requestHeaders'
  | 'setFeedURL'
  | 'checkForUpdates'
  | 'downloadUpdate'
  | 'quitAndInstall'
  | 'on'
  | 'removeListener'
>;

interface UpdatePreferences {
  updatePolicy: DesktopUpdatePolicy;
  ignoredVersion?: string;
}

interface DesktopUpdaterOptions {
  currentVersion: string;
  capability: UpdateCapability;
  preferences: UpdatePreferences;
  savePreferences: (preferences: UpdatePreferences) => void;
  getNativeUpdater: () => Promise<NativeUpdater>;
  onAppImageFilenameUpdated?: (path: string) => void;
  listWorkingPanes: () => Promise<DesktopUpdateWorkingPane[]>;
  install: (quitAndInstall: () => void) => Promise<void>;
  onStateChange: (state: DesktopUpdateState) => void;
  request?: typeof fetch;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newerRelease(tag: unknown, currentVersion: string): DesktopUpdateRelease | undefined {
  if (typeof tag !== 'string') throw new Error('Unable to compare release versions.');
  const version = semver.valid(tag);
  const current = semver.valid(currentVersion);
  if (!version || !current) throw new Error('Unable to compare release versions.');
  if (!semver.gt(version, current)) return undefined;
  return { version, url: `${RELEASE_PAGE_URL}${encodeURIComponent(tag)}` };
}

export class DesktopUpdater {
  private state: DesktopUpdateState;
  private backend: NativeUpdater | undefined;
  private checkPromise: Promise<DesktopUpdateState> | undefined;
  private downloadPromise: Promise<DesktopUpdateState> | undefined;
  private installPromise: Promise<DesktopUpdateInstallResult> | undefined;
  private backgroundTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private disposed = false;

  constructor(private readonly options: DesktopUpdaterOptions) {
    this.state = {
      ...options.capability,
      currentVersion: options.currentVersion,
      policy: options.preferences.updatePolicy,
      ignoredVersion: semver.valid(options.preferences.ignoredVersion ?? '') ?? undefined,
      status: 'idle',
    };
  }

  getState(): DesktopUpdateState {
    return this.state;
  }

  private update(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
    if (!this.disposed) {
      this.state = { ...this.state, ...patch };
      this.options.onStateChange(this.state);
    }
    return this.state;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.syncBackgroundChecks();
  }

  private syncBackgroundChecks(): void {
    clearInterval(this.backgroundTimer);
    this.backgroundTimer = undefined;
    if (!this.started || this.disposed || this.state.source === 'source' || this.state.policy === 'off') {
      return;
    }
    void this.checkForUpdates(false);
    this.backgroundTimer = setInterval(() => {
      void this.checkForUpdates(false);
    }, BACKGROUND_CHECK_INTERVAL_MS);
    this.backgroundTimer.unref?.();
  }

  setPolicy(policy: DesktopUpdatePolicy): DesktopUpdateState {
    if (policy !== 'notify' && policy !== 'off') throw new Error('Invalid update policy.');
    if (policy === this.state.policy) return this.state;
    this.options.savePreferences({ updatePolicy: policy, ignoredVersion: this.state.ignoredVersion });
    this.update({ policy });
    this.syncBackgroundChecks();
    return this.state;
  }

  ignoreUpdate(version: string): DesktopUpdateState {
    const normalized = typeof version === 'string' ? semver.valid(version) : null;
    if (!normalized || normalized !== this.state.release?.version) {
      throw new Error('Update version is no longer available.');
    }
    this.options.savePreferences({ updatePolicy: this.state.policy, ignoredVersion: normalized });
    return this.update({ ignoredVersion: normalized });
  }

  private readonly onProgress = ({ percent }: { percent: number }) => {
    if (this.state.status !== 'downloading' || !Number.isFinite(percent)) return;
    const progress = Math.round(Math.min(100, Math.max(0, percent)));
    if (progress !== this.state.progress) this.update({ progress });
  };

  private readonly onBackendError = (error: Error) => {
    if (this.state.status === 'checking' || this.state.status === 'downloading') {
      this.update({ status: 'error', error: errorMessage(error), progress: undefined });
    }
  };

  private readonly onAppImageFilenameUpdated = (path: string) => {
    try {
      this.options.onAppImageFilenameUpdated?.(path);
    } catch (error) {
      console.warn('[24hours-electron] Failed to migrate AppImage launch entries:', error);
    }
  };

  private async getBackend(): Promise<NativeUpdater> {
    if (this.backend) return this.backend;
    const backend = await this.options.getNativeUpdater();
    if (this.disposed) throw new Error('The application is shutting down.');
    backend.autoDownload = false;
    backend.autoInstallOnAppQuit = false;
    backend.autoRunAppAfterInstall = true;
    backend.setFeedURL({ provider: 'github', owner: 'coldxiangyu163', repo: '24hours' });
    // The library normally sends a persistent staging identifier with every check.
    backend.requestHeaders = { 'x-user-staging-id': '' };
    backend.allowPrerelease = false;
    backend.allowDowngrade = false;
    backend.on('download-progress', this.onProgress);
    backend.on('error', this.onBackendError);
    if (this.state.source === 'appimage' && this.options.onAppImageFilenameUpdated) {
      backend.on('appimage-filename-updated', this.onAppImageFilenameUpdated);
    }
    this.backend = backend;
    return backend;
  }

  checkForUpdates(manual = true): Promise<DesktopUpdateState> {
    if (this.checkPromise) return this.checkPromise;
    if (
      this.disposed ||
      (!manual && (this.state.policy === 'off' || this.state.source === 'source')) ||
      this.downloadPromise ||
      this.installPromise ||
      this.state.status === 'downloaded' ||
      this.state.status === 'installing'
    ) {
      return Promise.resolve(this.state);
    }
    this.checkPromise = this.performCheck().finally(() => { this.checkPromise = undefined; });
    return this.checkPromise;
  }

  private async performCheck(): Promise<DesktopUpdateState> {
    this.update({ status: 'checking', release: undefined, error: undefined, progress: undefined });
    try {
      let release: DesktopUpdateRelease | undefined;
      if (this.state.canAutoUpdate) {
        const backend = await this.getBackend();
        const result = await backend.checkForUpdates();
        if (result?.updateInfo && result.isUpdateAvailable !== false) {
          release = newerRelease(`v${result.updateInfo.version}`, this.state.currentVersion);
        }
      } else {
        const request = this.options.request ?? fetch;
        const response = await request(LATEST_RELEASE_URL, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(RELEASE_REQUEST_TIMEOUT_MS),
          redirect: 'error',
        });
        if (!response.ok) throw new Error(`Update check failed (HTTP ${response.status}).`);
        const data = (await response.json()) as { tag_name?: unknown; draft?: boolean; prerelease?: boolean };
        if (!data.draft && !data.prerelease) {
          release = newerRelease(data.tag_name, this.state.currentVersion);
        }
      }
      return this.update({ status: release ? 'available' : 'up-to-date', release, error: undefined });
    } catch (error) {
      return this.update({ status: 'error', error: errorMessage(error) });
    }
  }

  downloadUpdate(): Promise<DesktopUpdateState> {
    if (this.downloadPromise) return this.downloadPromise;
    if (
      this.disposed || !this.state.canAutoUpdate || !this.state.release || this.checkPromise ||
      (this.state.status !== 'available' && this.state.status !== 'error')
    ) {
      return Promise.reject(new Error('No update is available to download.'));
    }
    this.downloadPromise = this.performDownload().finally(() => { this.downloadPromise = undefined; });
    return this.downloadPromise;
  }

  private async performDownload(): Promise<DesktopUpdateState> {
    this.update({ status: 'downloading', progress: 0, error: undefined });
    try {
      const backend = await this.getBackend();
      await backend.downloadUpdate();
      return this.update({ status: 'downloaded', progress: 100, error: undefined });
    } catch (error) {
      return this.update({ status: 'error', progress: undefined, error: errorMessage(error) });
    }
  }

  installUpdate(force = false): Promise<DesktopUpdateInstallResult> {
    if (this.installPromise) return this.installPromise;
    if (this.disposed || !this.state.canAutoUpdate || this.state.status !== 'downloaded') {
      return Promise.resolve({ status: 'blocked', error: 'No downloaded update is ready to install.' });
    }
    this.installPromise = this.performInstall(force).finally(() => { this.installPromise = undefined; });
    return this.installPromise;
  }

  private async performInstall(force: boolean): Promise<DesktopUpdateInstallResult> {
    let panes: DesktopUpdateWorkingPane[] = [];
    let probeError: string | undefined;
    try {
      panes = await this.options.listWorkingPanes();
    } catch (error) {
      probeError = errorMessage(error);
    }
    if (!force && (panes.length > 0 || probeError)) {
      return { status: 'confirmation-required', panes, probeError };
    }
    try {
      const backend = await this.getBackend();
      this.update({ status: 'installing', error: undefined });
      await this.options.install(() => {
        // quitAndInstall reports synchronous installer failures through its error event.
        let installError: Error | undefined;
        const captureError = (error: Error) => { installError = error; };
        backend.on('error', captureError);
        try {
          backend.quitAndInstall(false, true);
          if (installError) throw installError;
        } finally {
          backend.removeListener('error', captureError);
        }
      });
      return { status: 'started' };
    } catch (error) {
      const message = errorMessage(error);
      this.update({ status: 'downloaded', error: message });
      return { status: 'blocked', error: message };
    }
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.backgroundTimer);
    this.backgroundTimer = undefined;
    const backend = this.backend;
    if (backend) {
      backend.removeListener('download-progress', this.onProgress);
      // During update installation, shutdown disposes this controller before
      // quitAndInstall emits the AppImage rename event.
      const pendingInstall = this.installPromise;
      if (!pendingInstall) backend.removeListener('appimage-filename-updated', this.onAppImageFilenameUpdated);
      void Promise.allSettled([this.checkPromise, this.downloadPromise, pendingInstall]).then(() => {
        if (pendingInstall) backend.removeListener('appimage-filename-updated', this.onAppImageFilenameUpdated);
        backend.removeListener('error', this.onBackendError);
      });
    }
  }
}
