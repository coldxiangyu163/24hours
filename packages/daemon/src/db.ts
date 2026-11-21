import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface DaemonDatabase {
  db: DatabaseSync;
  dbPath: string;
  close(): void;
}

/**
 * Opens a SQLite database using Node 24 / Electron built-in `node:sqlite` (`DatabaseSync`).
 * Zero native C++ addon ABI mismatches between plain Node and Electron!
 */
export function openDaemonDatabase(dbPath: string): DaemonDatabase {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  return {
    db,
    dbPath,
    close: () => db.close(),
  };
}
