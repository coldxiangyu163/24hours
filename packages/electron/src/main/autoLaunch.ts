import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { app } from 'electron';
import { APP_NAME } from '@24hours/shared';

export const HIDDEN_LAUNCH_ARG = '--hidden';
export const LINUX_AUTOSTART_FILENAME = '24hours.desktop';

export type LoginItemSettingsPayload = Electron.Settings & {
  openAsHidden?: boolean;
};

export type LoginItemSettingsResult = Partial<Electron.LoginItemSettings> & {
  wasOpenedAsHidden?: boolean;
};

export interface StartHiddenOptions {
  argv?: readonly string[];
  platform?: NodeJS.Platform;
  getLoginItemSettings?: () => LoginItemSettingsResult;
}

export interface AutoLaunchEnvironment {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  execPath?: string;
  setLoginItemSettings?: (settings: LoginItemSettingsPayload) => void;
}

/**
 * Determines whether the desktop app was started in silent tray mode
 * (`--hidden` CLI flag, or macOS Login Item `wasOpenedAsHidden` / `wasOpenedAtLogin`).
 */
export function shouldStartHidden(options: StartHiddenOptions = {}): boolean {
  const argv = options.argv ?? process.argv;
  if (argv.includes(HIDDEN_LAUNCH_ARG)) {
    return true;
  }

  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    try {
      const settings: LoginItemSettingsResult = (
        options.getLoginItemSettings ?? (() => app.getLoginItemSettings())
      )();
      if (settings?.wasOpenedAsHidden || settings?.wasOpenedAtLogin) {
        return true;
      }
    } catch {
      // Ignore platforms/environments where login item settings cannot be queried
    }
  }
  return false;
}

export function resolveLinuxAutostartDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const baseDir =
    xdgConfigHome && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(homeDir, '.config');
  return join(baseDir, 'autostart');
}

export function resolveLinuxAutostartDesktopPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  return join(resolveLinuxAutostartDir(env, homeDir), LINUX_AUTOSTART_FILENAME);
}

/**
 * Escapes an executable path/argument for a Freedesktop `.desktop` `Exec=` key.
 * Rejects newlines/NUL bytes to prevent INI entry injection and escapes `%` as `%%`
 * so desktop launchers never treat path fragments as field codes.
 */
export function escapeDesktopExecArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Autostart executable path must not contain newlines or NUL bytes.');
  }
  const percentSafe = arg.replace(/%/g, '%%');
  if (!/[\s"'\\><~|&;$*?#()`]/.test(percentSafe)) {
    return percentSafe;
  }
  // Per Desktop Entry spec: quote the argument, escape reserved chars inside quotes,
  // and double backslashes for the general Desktop Entry string parser.
  const inner = percentSafe.replace(/([\\"`$])/g, '\\$1').replace(/\\/g, '\\\\');
  return `"${inner}"`;
}

export function resolveLinuxAutostartExecPath(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string {
  const appImagePath = env.APPIMAGE?.trim();
  const resolved = appImagePath || execPath.trim();
  if (!resolved) {
    throw new Error('Unable to resolve executable path for Linux autostart entry.');
  }
  return resolved;
}

export function buildLinuxAutostartDesktopEntry(execPath: string): string {
  const escapedExec = escapeDesktopExecArg(execPath);
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${APP_NAME}`,
    'Comment=Multi-agent persistent terminal workbench',
    `Exec=${escapedExec} ${HIDDEN_LAUNCH_ARG}`,
    'Terminal=false',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/**
 * Explicitly applies the user's `launchAtLogin` toggle to the host OS login-item mechanism.
 * MUST ONLY be called in response to an explicit user `PREFS_SET` toggle — NEVER silently on startup.
 */
export function applyLaunchAtLoginSetting(
  enabled: boolean,
  options: AutoLaunchEnvironment = {},
): void {
  const platform = options.platform ?? process.platform;

  if (platform === 'darwin' || platform === 'win32') {
    const setSettings =
      options.setLoginItemSettings ??
      ((settings: LoginItemSettingsPayload) => app.setLoginItemSettings(settings as Electron.Settings));
    try {
      setSettings({
        openAtLogin: enabled,
        openAsHidden: true,
        args: [HIDDEN_LAUNCH_ARG],
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to update system login item settings: ${detail}`);
    }
    return;
  }

  if (platform === 'linux') {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? homedir();
    const desktopPath = resolveLinuxAutostartDesktopPath(env, homeDir);

    if (!enabled) {
      try {
        if (existsSync(desktopPath)) {
          rmSync(desktopPath, { force: true });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to remove Linux autostart entry (${desktopPath}): ${detail}`);
      }
      return;
    }

    const execPath = resolveLinuxAutostartExecPath(env, options.execPath ?? process.execPath);
    const content = buildLinuxAutostartDesktopEntry(execPath);
    const tmpPath = `${desktopPath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(desktopPath), { recursive: true });
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
      renameSync(tmpPath, desktopPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to write Linux autostart entry (${desktopPath}): ${detail}`);
    }
    return;
  }

  throw new Error(`Launch at login is not supported on platform "${platform}".`);
}
