import { createHash } from 'node:crypto';
import {
  chmodSync, createWriteStream, lstatSync, mkdirSync, mkdtempSync,
  readlinkSync, renameSync, rmSync, symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import semver from 'semver';
import { APP_VERSION } from '@24hours/shared';
import { migrateLinuxAppImageLaunchers } from '@24hours/shared/linuxAutostart';
import { CliUsageError, getBoolOption, getStringOption } from '../args.js';
import type { FetchLike } from '../client.js';
import { isSourceCliCheckout } from '../install.js';
import type { OfflineCommandContext } from './context.js';

const DEFAULT_REPO = 'coldxiangyu163/24hours';
const METADATA_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const CHECKSUM_FILENAME = 'SHA256SUMS.txt';
const SOURCE_UPDATE_COMMAND = 'git pull && pnpm build';

const FORMATS = {
  linux: ['AppImage', 'deb'],
  mac: ['dmg', 'zip'],
  win: ['exe', 'zip'],
} as const;

type ReleaseOS = keyof typeof FORMATS;
type ReleaseFormat = (typeof FORMATS)[ReleaseOS][number];
type ReleaseArch = 'x64' | 'arm64';

const UPDATE_OPTIONS: Readonly<Record<string, true>> = {
  check: true,
  version: true,
  repo: true,
  format: true,
  'install-dir': true,
  'dry-run': true,
  'no-verify': true,
};

interface UpdateOptions {
  repo: string;
  requestedVersion: string;
  os: ReleaseOS;
  arch: ReleaseArch;
  assetArch: string;
  format: ReleaseFormat;
  installDir: string;
  verifyChecksum: boolean;
}

interface ReleaseMetadata {
  version: string;
  assetNames?: Set<string>;
}

interface UpdatePlan extends UpdateOptions {
  currentVersion: string;
  targetVersion: string | null;
  updateAvailable: boolean | null;
  sourceCheckout: boolean;
  tag: string;
  releaseUrl: string;
  releaseApiUrl: string;
  assetName: string;
  downloadUrl: string;
  checksumsUrl: string;
  assetAvailable?: boolean;
  checksumsAvailable?: boolean;
}

interface UpdateResult extends UpdatePlan {
  status: 'checked' | 'dry-run' | 'up-to-date' | 'installed' | 'downloaded';
  assetPath?: string;
  launcherPath?: string;
  checksumVerified?: boolean;
  instructions?: string[];
}

function optionValue(ctx: OfflineCommandContext, name: string, envValue: string | undefined, fallback: string): string {
  const explicit = getStringOption(ctx.options, name);
  if (explicit !== undefined && !explicit.trim()) {
    throw new CliUsageError(`Option --${name} requires a value.`);
  }
  return explicit ?? (envValue || fallback);
}

function normalizeReleaseOS(raw: string): ReleaseOS {
  switch (raw.toLowerCase()) {
    case 'linux': return 'linux';
    case 'darwin':
    case 'mac':
    case 'macos':
    case 'osx': return 'mac';
    case 'win32':
    case 'win':
    case 'windows': return 'win';
    default: throw new CliUsageError(`Unsupported OS '${raw}'. Expected Linux, macOS or Windows.`);
  }
}

function normalizeReleaseArch(raw: string, os: ReleaseOS): ReleaseArch {
  const arch = raw.trim().toLowerCase();
  if (arch === 'x64' || arch === 'amd64' || arch === 'x86_64') return 'x64';
  if (os !== 'win' && (arch === 'arm64' || arch === 'aarch64')) return 'arm64';
  if (os === 'win') {
    throw new CliUsageError(`Unsupported Windows architecture '${raw}'. Set TWENTYFOUR_INSTALL_ARCH=x64 to select the Windows x64 package.`);
  }
  throw new CliUsageError(`Unsupported architecture '${raw}'. Supported release architectures: x64, arm64.`);
}

// Match the installers' canonical v-prefixed release tags and asset names.
function normalizeReleaseVersion(raw: string): string | null {
  const version = semver.valid(raw);
  return version && (raw === version || raw === `v${version}`) ? version : null;
}

function resolveUpdateOptions(ctx: OfflineCommandContext): UpdateOptions {
  const { env, cwd, options } = ctx;
  if (ctx.rest.length) throw new CliUsageError(`Unexpected update argument: ${ctx.rest[0]}`);
  for (const flag of Object.keys(options)) {
    if (!Object.hasOwn(UPDATE_OPTIONS, flag)) throw new CliUsageError(`Unknown update option: --${flag}`);
  }
  const repo = optionValue(ctx, 'repo', env.TWENTYFOUR_REPO, DEFAULT_REPO);
  if (repo.trim() !== repo || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo) || repo.includes('..') || repo.endsWith('/.')) {
    throw new CliUsageError(`Invalid --repo '${repo}'. Expected GitHub '<owner>/<repo>' format.`);
  }
  const rawVersion = optionValue(ctx, 'version', env.TWENTYFOUR_VERSION, 'latest');
  const requestedVersion = rawVersion === 'latest' ? rawVersion : normalizeReleaseVersion(rawVersion);
  if (!requestedVersion) {
    throw new CliUsageError(`Invalid --version '${rawVersion}'. Expected 'latest' or semver (e.g. 0.1.0 or v0.1.0).`);
  }
  const os = normalizeReleaseOS(env.TWENTYFOUR_INSTALL_OS || process.platform);
  const arch = normalizeReleaseArch(env.TWENTYFOUR_INSTALL_ARCH || process.arch, os);
  const rawFormat = optionValue(ctx, 'format', env.TWENTYFOUR_FORMAT, FORMATS[os][0]).trim().toLowerCase();
  const normalizedFormat = os === 'win' && rawFormat === 'nsis' ? 'exe' : rawFormat;
  const format = FORMATS[os].find((candidate) => candidate.toLowerCase() === normalizedFormat);
  if (!format) {
    throw new CliUsageError(`Unsupported format '${rawFormat}' for ${os}. Supported formats: ${FORMATS[os].join(', ')}.`);
  }
  const assetArch = os === 'linux' && arch === 'x64' ? (format === 'AppImage' ? 'x86_64' : 'amd64') : arch;
  const homeDir = (os === 'win' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const defaultInstallDir = format === 'AppImage' ? join(homeDir, '.local', 'bin') : join(homeDir, 'Downloads');
  const rawDir = optionValue(ctx, 'install-dir', env.TWENTYFOUR_INSTALL_DIR, defaultInstallDir);
  if (rawDir.includes('\0')) throw new CliUsageError('Invalid --install-dir: path contains a NUL byte.');
  const installDir = resolve(cwd, rawDir === '~' ? homeDir : /^~[/\\]/.test(rawDir) ? join(homeDir, rawDir.slice(2)) : rawDir);
  return { repo, requestedVersion, os, arch, assetArch, format, installDir, verifyChecksum: !getBoolOption(options, 'no-verify') };
}

function releaseApiUrl(options: UpdateOptions): string {
  const suffix = options.requestedVersion === 'latest' ? 'latest' : `tags/v${options.requestedVersion}`;
  return `https://api.github.com/repos/${options.repo}/releases/${suffix}`;
}

async function fetchReleaseMetadata(options: UpdateOptions, request: FetchLike): Promise<ReleaseMetadata> {
  const response = await request(releaseApiUrl(options), {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Release check failed (HTTP ${response.status}).`);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('tag_name' in data) || typeof data.tag_name !== 'string') {
    throw new Error('GitHub returned an invalid or unexpected release tag.');
  }
  const version = normalizeReleaseVersion(data.tag_name);
  if (!version || (options.requestedVersion !== 'latest' && version !== options.requestedVersion)) {
    throw new Error('GitHub returned an invalid or unexpected release tag.');
  }
  let assetNames: Set<string> | undefined;
  if ('assets' in data && Array.isArray(data.assets)) {
    assetNames = new Set();
    for (const asset of data.assets) {
      if (asset && typeof asset === 'object' && 'name' in asset && typeof asset.name === 'string') {
        assetNames.add(asset.name);
      }
    }
  }
  return { version, assetNames };
}

function buildUpdatePlan(options: UpdateOptions, sourceCheckout: boolean, release?: ReleaseMetadata): UpdatePlan {
  const targetVersion = release?.version ?? (options.requestedVersion === 'latest' ? null : options.requestedVersion);
  const tag = targetVersion ? `v${targetVersion}` : 'latest';
  const releaseRoot = `https://github.com/${options.repo}/releases`;
  const assetName = `24hours-${targetVersion ?? '<version>'}-${options.os}-${options.assetArch}.${options.format}`;
  const downloadRoot = `${releaseRoot}/download/${targetVersion ? tag : '<tag>'}`;
  return {
    ...options,
    currentVersion: APP_VERSION,
    targetVersion,
    updateAvailable: targetVersion === null ? null : semver.gt(targetVersion, APP_VERSION),
    sourceCheckout,
    tag,
    releaseUrl: targetVersion ? `${releaseRoot}/tag/${tag}` : `${releaseRoot}/latest`,
    releaseApiUrl: releaseApiUrl(options),
    assetName,
    downloadUrl: `${downloadRoot}/${assetName}`,
    checksumsUrl: `${targetVersion ? downloadRoot : `${releaseRoot}/latest/download`}/${CHECKSUM_FILENAME}`,
    assetAvailable: release?.assetNames?.has(assetName),
    checksumsAvailable: release?.assetNames?.has(CHECKSUM_FILENAME),
  };
}

async function fetchExpectedChecksum(plan: UpdatePlan, request: FetchLike): Promise<string> {
  const response = await request(plan.checksumsUrl, { signal: AbortSignal.timeout(METADATA_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Unable to download ${CHECKSUM_FILENAME} (HTTP ${response.status}).`);
  for (const line of (await response.text()).split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match?.[2] === plan.assetName) return match[1]!.toLowerCase();
  }
  throw new Error(`Asset '${plan.assetName}' not found in ${CHECKSUM_FILENAME}.`);
}

function assertLauncherReplaceable(path: string): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite existing non-symlink launcher: ${path}`);
  }
}

function installationInstructions(plan: UpdatePlan, assetPath: string, launcherPath?: string): string[] {
  const posixQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const powershellQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  if (plan.format === 'AppImage') return [`Run: ${posixQuote(launcherPath ?? join(plan.installDir, '24hours'))}`];
  if (plan.format === 'deb') return [`Install with: sudo apt install ${posixQuote(assetPath)}`];
  if (plan.os === 'mac') {
    return [
      plan.format === 'dmg'
        ? `Open the disk image and drag 24hours.app into /Applications: open ${posixQuote(assetPath)}`
        : `Extract into /Applications: ditto -x -k ${posixQuote(assetPath)} /Applications`,
      'If macOS Gatekeeper blocks the unsigned app, run: xattr -cr "/Applications/24hours.app"',
    ];
  }
  return plan.format === 'exe'
    ? [`Run the installer: Start-Process ${powershellQuote(assetPath)}`]
    : [`Extract the portable archive: Expand-Archive -LiteralPath ${powershellQuote(assetPath)} -DestinationPath ${powershellQuote(join(plan.installDir, '24hours'))} -Force`];
}

async function downloadUpdate(plan: UpdatePlan, request: FetchLike, env: NodeJS.ProcessEnv): Promise<UpdateResult> {
  if (plan.assetAvailable === false) throw new Error(`Release ${plan.tag} has no asset '${plan.assetName}'.`);
  if (plan.verifyChecksum && plan.checksumsAvailable === false) {
    throw new Error(`Release ${plan.tag} has no ${CHECKSUM_FILENAME}.`);
  }
  const assetPath = join(plan.installDir, plan.assetName);
  const launcherPath = plan.format === 'AppImage' ? join(plan.installDir, '24hours') : undefined;
  if (launcherPath) assertLauncherReplaceable(launcherPath);
  const previous = launcherPath && lstatSync(launcherPath, { throwIfNoEntry: false })?.isSymbolicLink()
    ? resolve(plan.installDir, readlinkSync(launcherPath)) : undefined;
  const expectedHash = plan.verifyChecksum ? await fetchExpectedChecksum(plan, request) : undefined;
  mkdirSync(plan.installDir, { recursive: true });
  // Stage in the destination filesystem so the verified artifact and launcher can be renamed atomically.
  const tempDir = mkdtempSync(join(plan.installDir, '.24hours-update-'));
  try {
    const tempAsset = join(tempDir, plan.assetName);
    const response = await request(plan.downloadUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) throw new Error(`Asset download failed (HTTP ${response.status}).`);
    const body = Readable.fromWeb(response.body);
    const writer = createWriteStream(tempAsset, { flags: 'wx', mode: 0o644 });
    if (expectedHash) {
      const hash = createHash('sha256');
      const hashStream = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(body, hashStream, writer);
      const actualHash = hash.digest('hex');
      if (actualHash !== expectedHash) {
        throw new Error(`SHA-256 checksum mismatch for ${plan.assetName} (expected ${expectedHash}, got ${actualHash}).`);
      }
    } else {
      await pipeline(body, writer);
    }
    const tempLauncher = join(tempDir, '24hours');
    if (launcherPath) {
      chmodSync(tempAsset, 0o755);
      symlinkSync(assetPath, tempLauncher);
      assertLauncherReplaceable(launcherPath);
    }
    renameSync(tempAsset, assetPath);
    if (launcherPath) renameSync(tempLauncher, launcherPath);
    if (previous?.endsWith('.AppImage')) migrateLinuxAppImageLaunchers(previous, assetPath, { env, homeDir: env.HOME || homedir() });
    return {
      ...plan,
      status: launcherPath ? 'installed' : 'downloaded',
      assetPath,
      launcherPath,
      checksumVerified: Boolean(expectedHash),
      instructions: installationInstructions(plan, assetPath, launcherPath),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function formatUpdateResult(result: UpdateResult): string {
  const lines = [
    ...(result.status === 'dry-run' ? ['Dry run (no network or file changes).'] : []),
    `Current version: ${result.currentVersion}`,
    `Target version: ${result.targetVersion ?? '<latest>'}`,
    `Update available: ${result.updateAvailable === null ? 'unknown' : result.updateAvailable ? 'yes' : 'no'}`,
    `Release: ${result.releaseUrl}`,
    `Asset: ${result.assetName}${result.assetAvailable === false ? ' (missing in release)' : ''}`,
    `Download URL: ${result.downloadUrl}`,
    `Checksums URL: ${result.checksumsUrl}${result.checksumsAvailable === false ? ' (missing in release)' : ''}`,
    `Install directory: ${result.installDir}`,
    `SHA-256 verification: ${result.checksumVerified ? 'verified' : result.verifyChecksum ? 'required' : 'disabled (--no-verify)'}`,
  ];
  if (result.sourceCheckout) lines.push(`Source checkout: ${SOURCE_UPDATE_COMMAND}`);
  if (result.status === 'up-to-date') lines.push('Already up to date.');
  if (result.assetPath) lines.push(`${result.status === 'installed' ? 'Installed' : 'Downloaded'}: ${result.assetPath}`);
  if (result.launcherPath) lines.push(`Launcher: ${result.launcherPath}`);
  if (result.instructions) lines.push(...result.instructions);
  return lines.join('\n');
}

export async function handleUpdateCommand(
  ctx: OfflineCommandContext,
  request: FetchLike = fetch,
): Promise<number> {
  const check = getBoolOption(ctx.options, 'check');
  const dryRun = getBoolOption(ctx.options, 'dry-run');
  if (check && dryRun) throw new CliUsageError('Use either --check or --dry-run.');
  const options = resolveUpdateOptions(ctx);
  const sourceCheckout = isSourceCliCheckout();
  if (sourceCheckout && !check && !dryRun) {
    throw new CliUsageError(`This CLI runs from a source checkout. Update it with: ${SOURCE_UPDATE_COMMAND}`);
  }

  const release = !dryRun && (check || options.requestedVersion === 'latest')
    ? await fetchReleaseMetadata(options, request)
    : undefined;
  const plan = buildUpdatePlan(options, sourceCheckout, release);
  let result: UpdateResult;
  if (dryRun) {
    result = { ...plan, status: 'dry-run', instructions: installationInstructions(plan, join(plan.installDir, plan.assetName)) };
  } else if (check) {
    result = { ...plan, status: 'checked' };
  } else if (options.requestedVersion === 'latest' && !plan.updateAvailable) {
    result = { ...plan, status: 'up-to-date' };
  } else {
    result = await downloadUpdate(plan, request, ctx.env);
  }
  ctx.printOutput(ctx.globals.json, result, formatUpdateResult(result));
  return 0;
}
