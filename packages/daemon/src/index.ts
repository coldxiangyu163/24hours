import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDefaultDataDir } from '@24hours/shared';
import { startDaemonServer } from './server.js';

export { openDaemonDatabase, type DaemonDatabase } from './db.js';
export {
  startDaemonServer,
  type DaemonServerHandle,
  type DaemonServerOptions,
} from './server.js';

async function main(): Promise<void> {
  const dataDir = resolveDefaultDataDir(process.platform, process.env, homedir());
  const dbPath = process.env.TWENTYFOUR_DB_PATH ?? join(dataDir, '24hours.db');
  const handle = await startDaemonServer({ dbPath });
  console.log(`[24hours-daemon] listening on ${handle.url} (db: ${dbPath})`);

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('[24hours-daemon] fatal startup error:', err);
    process.exit(1);
  });
}
