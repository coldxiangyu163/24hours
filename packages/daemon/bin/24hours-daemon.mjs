#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Package managers link this file before dist exists. Run the built entry in this
// process so its direct-run check, arguments, pipes and signal handlers still apply.
const entry = new URL('../dist/index.js', import.meta.url);
if (!existsSync(entry)) {
  console.error('[24hours-daemon] Run pnpm build from the 24hours source root before using this command.');
  process.exitCode = 1;
} else {
  process.argv[1] = fileURLToPath(entry);
  await import(entry.href);
}
