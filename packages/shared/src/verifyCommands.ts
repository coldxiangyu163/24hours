import type { VerifyCommandConfig } from './types/domain.js';

/**
 * Derives a short human-readable verify step name from a detected CLI command.
 */
export function deriveVerifyStepName(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return 'Verify';
  const parts = trimmed.split(/\s+/);
  const first = parts[0] ?? '';
  if (
    (first === 'npm' || first === 'pnpm' || first === 'yarn' || first === 'bun') &&
    parts.length >= 2
  ) {
    const sub = parts[1] === 'run' ? parts[2] : parts[1];
    if (sub) return sub;
  }
  if (first === 'make' && parts[1]) return parts[1];
  if (first === 'uv' && parts[1] === 'run' && parts[2]) return parts[2];
  return trimmed.length > 24 ? `${trimmed.slice(0, 23)}…` : trimmed;
}

/**
 * Converts recommended verify command strings into validated `VerifyCommandConfig` entries,
 * filtering out duplicates that already exist in `existing`.
 */
export function toVerifyCommandConfigs(
  commands: readonly string[],
  existing: readonly VerifyCommandConfig[] = [],
): VerifyCommandConfig[] {
  const existingSet = new Set(existing.map((c) => c.command.trim()).filter(Boolean));
  const now = Date.now();
  const added: VerifyCommandConfig[] = [];
  for (let i = 0; i < commands.length; i += 1) {
    const cmd = commands[i]?.trim();
    if (!cmd || existingSet.has(cmd)) continue;
    existingSet.add(cmd);
    added.push({
      id: `verify-rec-${now}-${i}`,
      name: deriveVerifyStepName(cmd),
      command: cmd,
      timeoutMs: 120_000,
      optional: false,
      cwdScope: 'workspace',
    });
  }
  return added;
}
