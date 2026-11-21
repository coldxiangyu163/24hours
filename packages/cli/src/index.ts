#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  API_ROUTES,
  APP_VERSION,
  DEFAULT_DAEMON_URL,
  HOOK_ENV_VARS,
  type DaemonHealth,
  type GetAdaptersResponse,
} from '@24hours/shared';

export function getDaemonUrl(): string {
  return (process.env[HOOK_ENV_VARS.DAEMON_URL] || DEFAULT_DAEMON_URL).replace(/\/+$/, '');
}

export async function runCli(argv: string[]): Promise<number> {
  const [command] = argv;
  const baseUrl = getDaemonUrl();

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(
      [
        `24h CLI v${APP_VERSION} (daemon: ${baseUrl})`,
        '',
        'Usage:',
        '  24h health       Check local daemon health',
        '  24h adapters     List configured CLI adapters & squad templates',
        '  24h --version    Print CLI version',
      ].join('\n'),
    );
    return 0;
  }

  if (command === '--version' || command === '-v') {
    console.log(APP_VERSION);
    return 0;
  }

  if (command === 'health') {
    const res = await fetch(`${baseUrl}${API_ROUTES.HEALTH}`);
    if (!res.ok) {
      console.error(`Daemon returned HTTP ${res.status}`);
      return 1;
    }
    const health = (await res.json()) as DaemonHealth;
    console.log(JSON.stringify(health, null, 2));
    return 0;
  }

  if (command === 'adapters') {
    const res = await fetch(`${baseUrl}${API_ROUTES.ADAPTERS}`);
    if (!res.ok) {
      console.error(`Daemon returned HTTP ${res.status}`);
      return 1;
    }
    const data = (await res.json()) as GetAdaptersResponse;
    console.log(JSON.stringify(data, null, 2));
    return 0;
  }

  console.error(`Unknown command: ${command}. Run "24h --help" for usage.`);
  return 1;
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[24h] error:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
