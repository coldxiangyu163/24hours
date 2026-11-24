const GENERIC_ADAPTER_WORDS = new Set([
  'cli',
  'code',
  'coding',
  'agent',
  'interactive',
  'shell',
  'tool',
  'app',
  'tui',
  'bin',
  'ai',
  'the',
  'my',
  'oh',
]);

const VERSION_CORE_PATTERN = 'v?(\\d+(?:\\.\\d+)+(?:-[0-9A-Za-z.]+)?)';
const BARE_VERSION_RE = new RegExp(`^${VERSION_CORE_PATTERN}(?:\\s+.*)?$`, 'i');
const KEYWORD_VERSION_RE = new RegExp(
  `^(?:GNU\\s+)?([A-Za-z0-9@._/-]+(?:\\s+[A-Za-z0-9._-]+)?),?\\s+version\\s+${VERSION_CORE_PATTERN}(?:\\(\\d+\\)-release)?(?:\\s+.*)?$`,
  'i',
);
const SLASH_VERSION_RE = new RegExp(`^([@A-Za-z0-9._/-]+)\\/${VERSION_CORE_PATTERN}(?:\\s+.*)?$`, 'i');
const PREFIXED_VERSION_RE = new RegExp(`^(.+?)\\s+${VERSION_CORE_PATTERN}(?:\\s+.*)?$`, 'i');

function normalizeCompact(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeHyphenated(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildAdapterAliases(adapterName: string): Set<string> {
  const aliases = new Set<string>();
  const trimmed = adapterName.trim();
  if (!trimmed) return aliases;

  const add = (candidate: string) => {
    const lower = candidate.trim().toLowerCase();
    if (!lower) return;
    aliases.add(lower);
    const hyphenated = normalizeHyphenated(lower);
    if (hyphenated) aliases.add(hyphenated);
    const compact = normalizeCompact(lower);
    if (compact) aliases.add(compact);
  };

  for (const match of trimmed.matchAll(/\(([^)]+)\)/g)) {
    const inner = match[1]?.trim();
    if (inner) {
      add(inner);
      add(`${inner}-cli`);
    }
  }

  const base = trimmed.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (base) {
    add(base);
    const words = base
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);

    if (words.length >= 2) {
      const acronym = words.map((w) => w[0]).join('');
      if (acronym.length >= 2) {
        add(acronym);
        add(`${acronym}-cli`);
      }
    }

    for (const word of words) {
      if (!GENERIC_ADAPTER_WORDS.has(word) && word.length >= 2) {
        add(word);
        add(`${word}-cli`);
      }
    }
  }

  return aliases;
}

function matchesAdapterAlias(prefix: string, aliases: Set<string>): boolean {
  const cleaned = prefix.trim().toLowerCase().replace(/^@[^/]+\//, '');
  if (!cleaned) return false;
  if (cleaned === 'version' || cleaned === 'ver') return true;
  if (aliases.has(cleaned)) return true;

  const hyphenated = normalizeHyphenated(cleaned);
  if (hyphenated && aliases.has(hyphenated)) return true;

  const compact = normalizeCompact(cleaned);
  if (compact && aliases.has(compact)) return true;

  const parts = hyphenated.split('-').filter(Boolean);
  if (parts.length > 1) {
    const first = parts[0];
    const restAreGeneric = parts.slice(1).every((part) => GENERIC_ADAPTER_WORDS.has(part));
    if (first && restAreGeneric && aliases.has(first)) {
      return true;
    }
  }

  return false;
}

/**
 * Formats raw CLI `--version` strings into compact mono-friendly labels for adapter cards,
 * stripping duplicated adapter product names and noisy platform/target triples while keeping
 * meaningful runtime identifiers (such as `zsh 5.9.2` or `bash 5.2.21` for Interactive Shell).
 */
export function formatCompactAdapterVersion(
  adapterName: string,
  rawVersion?: string,
): string | null {
  if (!rawVersion) return null;

  const firstLine = rawVersion
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  const stripped = collapsed.replace(/(?:\s*\([^)]*\))+$/, '').trim();
  if (!stripped) return collapsed;

  const aliases = buildAdapterAliases(adapterName);

  // 1. Bare version at start (e.g. "2.1.318 (Claude Code)" -> "2.1.318", "v1.5.14" -> "1.5.14")
  const bareMatch = stripped.match(BARE_VERSION_RE);
  if (bareMatch?.[1]) {
    return bareMatch[1];
  }

  // 2. Explicit "<tool>, version <ver>" / "GNU bash, version 5.2.21(1)-release"
  const keywordMatch = stripped.match(KEYWORD_VERSION_RE);
  if (keywordMatch?.[1] && keywordMatch[2]) {
    const prefix = keywordMatch[1].trim();
    const version = keywordMatch[2];
    return matchesAdapterAlias(prefix, aliases) ? version : `${prefix} ${version}`;
  }

  // 3. Slash-delimited "<tool>/<ver>" (e.g. "omp/19.1.1" -> "19.1.1")
  const slashMatch = stripped.match(SLASH_VERSION_RE);
  if (slashMatch?.[1] && slashMatch[2]) {
    const prefix = slashMatch[1].trim();
    const version = slashMatch[2];
    return matchesAdapterAlias(prefix, aliases) ? version : `${prefix} ${version}`;
  }

  // 4. Space-delimited "<tool> <ver>" (e.g. "codex-cli 0.169.0" -> "0.169.0", "zsh 5.9.2" -> "zsh 5.9.2")
  const prefixedMatch = stripped.match(PREFIXED_VERSION_RE);
  if (prefixedMatch?.[1] && prefixedMatch[2]) {
    const prefix = prefixedMatch[1].trim();
    const version = prefixedMatch[2];
    return matchesAdapterAlias(prefix, aliases) ? version : `${prefix} ${version}`;
  }

  return stripped;
}
