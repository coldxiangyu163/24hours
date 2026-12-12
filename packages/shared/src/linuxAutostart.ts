import {
  existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const HIDDEN_LAUNCH_ARG = '--hidden';
export const LINUX_AUTOSTART_FILENAME = '24hours.desktop';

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
  { env = process.env, homeDir = homedir() }: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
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
      console.warn('[24hours] Failed to migrate AppImage launcher:', launcher, error);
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
    console.warn('[24hours] Failed to migrate Linux autostart entry:', desktopPath, error);
  }
}
