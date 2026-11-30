interface HeadlessSessionInput {
  commandLine?: {
    getSwitchValue?(name: string): string;
    hasSwitch?(name: string): boolean;
  };
  argv?: readonly string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const OZONE_PLATFORM_SWITCH = '--ozone-platform';
const OZONE_PLATFORM_PREFIX = `${OZONE_PLATFORM_SWITCH}=`;

export function isHeadlessSession({
  commandLine,
  argv = process.argv,
  platform = process.platform,
  env = process.env,
}: HeadlessSessionInput = {}): boolean {
  if (commandLine?.hasSwitch?.('headless')) return true;

  // Electron reports Chromium's effective platform switch.
  let ozonePlatform = commandLine?.getSwitchValue?.('ozone-platform')?.trim();
  if (!ozonePlatform) {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === '--') break;
      if (arg === '--headless' || arg.startsWith('--headless=')) return true;
      if (arg === OZONE_PLATFORM_SWITCH) {
        ozonePlatform = argv[index + 1];
      } else if (arg.startsWith(OZONE_PLATFORM_PREFIX)) {
        ozonePlatform = arg.slice(OZONE_PLATFORM_PREFIX.length);
      }
    }
    ozonePlatform = ozonePlatform?.trim();
  }
  return (
    ozonePlatform?.toLowerCase() === 'headless' ||
    (platform === 'linux' && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim())
  );
}

export function shouldSkipQuitConfirmation(input: HeadlessSessionInput = {}): boolean {
  if (isHeadlessSession(input)) return true;
  const value = (input.env ?? process.env).TWENTYFOUR_SKIP_QUIT_CONFIRM?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}
