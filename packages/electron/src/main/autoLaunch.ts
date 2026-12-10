import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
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

export interface AutoLaunchArgsOptions {
  isPackaged?: boolean;
  appPath?: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface AutoLaunchEnvironment extends AutoLaunchArgsOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  setLoginItemSettings?: (settings: LoginItemSettingsPayload) => void;
  getLoginItemSettings?: (
    options?: Electron.LoginItemSettingsOptions,
  ) => LoginItemSettingsResult | undefined;
}

/**
 * Checks whether an argv / commandLine array contains the `--hidden` silent launch flag.
 */
export function hasHiddenLaunchArg(argv: readonly string[] = process.argv): boolean {
  return Array.isArray(argv) && argv.includes(HIDDEN_LAUNCH_ARG);
}

/**
 * Determines whether the desktop app was started in silent tray mode
 * (`--hidden` CLI flag, or macOS Login Item `wasOpenedAsHidden` / `wasOpenedAtLogin`).
 */
export function shouldStartHidden(options: StartHiddenOptions = {}): boolean {
  const argv = options.argv ?? process.argv;
  if (hasHiddenLaunchArg(argv)) {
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

/**
 * Resolves the launch arguments for autostart entries.
 * - Packaged builds (or AppImage launches): `['--hidden']`.
 * - Unpackaged source launches (`!app.isPackaged`): preserves the absolute app entry path
 *   before `'--hidden'` so Electron launches 24hours instead of its default welcome screen.
 */
export function resolveAutoLaunchArgs(options: AutoLaunchArgsOptions = {}): string[] {
  const env = options.env ?? process.env;
  const isPackaged =
    options.isPackaged ?? (Boolean(env.APPIMAGE?.trim()) || Boolean(app?.isPackaged));

  if (isPackaged) {
    return [HIDDEN_LAUNCH_ARG];
  }

  const explicitAppPath = options.appPath?.trim();
  if (explicitAppPath) {
    return [resolve(explicitAppPath), HIDDEN_LAUNCH_ARG];
  }

  const explicitArgvEntry =
    options.argv && options.argv[1] && !options.argv[1].startsWith('-')
      ? options.argv[1].trim()
      : '';
  if (explicitArgvEntry) {
    return [resolve(explicitArgvEntry), HIDDEN_LAUNCH_ARG];
  }

  const runtimeAppPath =
    typeof app?.getAppPath === 'function' ? app.getAppPath()?.trim() || '' : '';
  if (runtimeAppPath) {
    return [resolve(runtimeAppPath), HIDDEN_LAUNCH_ARG];
  }

  const fallbackArgvEntry =
    process.argv[1] && !process.argv[1].startsWith('-') ? process.argv[1].trim() : '';
  if (fallbackArgvEntry) {
    return [resolve(fallbackArgvEntry), HIDDEN_LAUNCH_ARG];
  }

  return [HIDDEN_LAUNCH_ARG];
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

/**
 * Formats the Freedesktop `Exec=` command line.
 * GLib/GIO (`gio launch`) checks `argv[0]` on disk before expanding `%%` field-code escapes,
 * so executable paths containing `%` are wrapped via `/bin/sh -c 'exec "$@"' _` where `%%`
 * expands cleanly to `%` in arguments and `exec "$@"` preserves all characters literally.
 */
export function formatDesktopExecLine(
  execPath: string,
  args: readonly string[] = [HIDDEN_LAUNCH_ARG],
): string {
  const tokens = execPath.includes('%')
    ? ['/bin/sh', '-c', 'exec "$@"', '_', execPath, ...args]
    : [execPath, ...args];
  return tokens.map(escapeDesktopExecArg).join(' ');
}

export function buildLinuxAutostartDesktopEntry(
  execPath: string,
  args: readonly string[] = [HIDDEN_LAUNCH_ARG],
): string {
  const execLine = formatDesktopExecLine(execPath, args);
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${APP_NAME}`,
    'Comment=Multi-agent persistent terminal workbench',
    `Exec=${execLine}`,
    'Terminal=false',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

// Prepare the replacement on the same filesystem and recheck the existing entry
// before renaming, so a concurrent launcher change can be preserved.
function replaceLaunchEntry(
  path: string,
  create: (tempPath: string) => void,
  stillMatches: () => boolean,
): void {
  const tempDir = mkdtempSync(join(dirname(path), '.24hours-update-'));
  try {
    const tempPath = join(tempDir, 'entry');
    create(tempPath);
    if (stillMatches()) renameSync(tempPath, path);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function migrateLinuxAppImageLaunchers(
  oldPath: string,
  newPath: string,
  { env = process.env, homeDir = homedir() }: Pick<AutoLaunchEnvironment, 'env' | 'homeDir'> = {},
): void {
  if (!isAbsolute(oldPath) || !isAbsolute(newPath) || resolve(oldPath) === resolve(newPath) ||
      !lstatSync(newPath, { throwIfNoEntry: false })?.isFile()) {
    return;
  }

  const launchers = new Set([
    join(dirname(oldPath), '24hours'),
    join(homeDir, '.local', 'bin', '24hours'),
  ]);
  const oldImage = resolve(oldPath);
  for (const launcher of launchers) {
    const pointsToOldImage = () => lstatSync(launcher, { throwIfNoEntry: false })?.isSymbolicLink() &&
      resolve(dirname(launcher), readlinkSync(launcher)) === oldImage;
    try {
      if (pointsToOldImage()) {
        replaceLaunchEntry(launcher, (tempPath) => symlinkSync(newPath, tempPath), () => Boolean(pointsToOldImage()));
      }
    } catch (error) {
      console.warn('[24hours-electron] Failed to migrate AppImage launcher:', launcher, error);
    }
  }

  const desktopPath = resolveLinuxAutostartDesktopPath(env, homeDir);
  try {
    const entry = lstatSync(desktopPath, { throwIfNoEntry: false });
    if (!entry?.isFile()) return;
    const content = readFileSync(desktopPath, 'utf8');
    const oldExec = formatDesktopExecLine(oldPath, []);
    const newExec = formatDesktopExecLine(newPath, []);
    const updated = content.replace(/^Exec=([^\r\n]*)/m, (line, exec: string) => {
      const suffix = exec.slice(oldExec.length);
      if (!exec.startsWith(oldExec) || (suffix && !/^[ \t]/.test(suffix))) return line;
      return `Exec=${newExec}${suffix}`;
    });
    if (updated !== content) {
      replaceLaunchEntry(
        desktopPath,
        (tempPath) => writeFileSync(tempPath, updated, { encoding: 'utf8', mode: entry.mode & 0o777 }),
        () => Boolean(lstatSync(desktopPath, { throwIfNoEntry: false })?.isFile()) &&
          readFileSync(desktopPath, 'utf8') === content,
      );
    }
  } catch (error) {
    console.warn('[24hours-electron] Failed to migrate Linux autostart entry:', desktopPath, error);
  }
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
  const launchArgs = resolveAutoLaunchArgs({
    isPackaged: options.isPackaged,
    appPath: options.appPath,
    argv: options.argv,
    env: options.env,
  });

  if (platform === 'darwin' || platform === 'win32') {
    const setSettings =
      options.setLoginItemSettings ??
      ((settings: LoginItemSettingsPayload) =>
        app.setLoginItemSettings(settings as Electron.Settings));
    const getSettings =
      options.getLoginItemSettings ??
      (options.setLoginItemSettings
        ? undefined
        : (query?: Electron.LoginItemSettingsOptions) =>
            typeof app?.getLoginItemSettings === 'function'
              ? query
                ? app.getLoginItemSettings(query)
                : app.getLoginItemSettings()
              : undefined);

    try {
      setSettings({
        openAtLogin: enabled,
        openAsHidden: true,
        args: launchArgs,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to update system login item settings: ${detail}`);
    }

    if (getSettings) {
      let verified: LoginItemSettingsResult | undefined;
      try {
        // On Windows, `args` must match what was passed to `setLoginItemSettings`.
        verified = platform === 'win32' ? getSettings({ args: launchArgs }) : getSettings();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to verify system login item settings: ${detail}`);
      }

      if (
        verified &&
        typeof verified.openAtLogin === 'boolean' &&
        verified.openAtLogin !== enabled
      ) {
        const statusHint =
          typeof verified.status === 'string' && verified.status
            ? ` (status: ${verified.status})`
            : '';
        throw new Error(
          `System login item setting did not take effect (expected openAtLogin=${enabled}, got ${verified.openAtLogin}${statusHint}).`,
        );
      }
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
    const content = buildLinuxAutostartDesktopEntry(execPath, launchArgs);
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
