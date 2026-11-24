import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatCompactAdapterVersion } from '../src/components/common/formatVersion';
import { writeTextToClipboard } from '../src/components/common/CopyButton';

describe('formatCompactAdapterVersion', () => {
  it('returns null for missing or blank version strings', () => {
    expect(formatCompactAdapterVersion('Claude Code', undefined)).toBeNull();
    expect(formatCompactAdapterVersion('Claude Code', '')).toBeNull();
    expect(formatCompactAdapterVersion('Claude Code', '   \n\t  ')).toBeNull();
  });

  it('strips duplicated product names and platform noise from CLI version outputs', () => {
    expect(formatCompactAdapterVersion('Claude Code', '2.1.318 (Claude Code)')).toBe('2.1.318');
    expect(formatCompactAdapterVersion('Codex CLI', 'codex-cli 0.169.0')).toBe('0.169.0');
    expect(formatCompactAdapterVersion('Oh My Pi (omp)', 'omp/19.1.1')).toBe('19.1.1');
    expect(
      formatCompactAdapterVersion('Interactive Shell', 'zsh 5.9.2 (x86_64-pc-linux-gnu)'),
    ).toBe('zsh 5.9.2');
  });

  it('handles additional real-world adapter and shell version formats cleanly', () => {
    expect(
      formatCompactAdapterVersion(
        'Interactive Shell',
        'GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)',
      ),
    ).toBe('bash 5.2.21');
    expect(formatCompactAdapterVersion('Interactive Shell', 'fish, version 3.7.1')).toBe(
      'fish 3.7.1',
    );
    expect(formatCompactAdapterVersion('Interactive Shell', '7.4.6')).toBe('7.4.6');
    expect(formatCompactAdapterVersion('Antigravity CLI (agy)', 'agy 1.5.14 (linux-x64)')).toBe(
      '1.5.14',
    );
    expect(formatCompactAdapterVersion('OpenCode', 'v1.19.5')).toBe('1.19.5');
    expect(formatCompactAdapterVersion('Pi Agent', 'pi-coding-agent 1.1.0')).toBe('1.1.0');
    expect(formatCompactAdapterVersion('Gemini CLI', 'gemini-cli 0.63.0-beta.1')).toBe(
      '0.63.0-beta.1',
    );
    expect(
      formatCompactAdapterVersion('Oh My Pi', 'omp/19.1.1 darwin-arm64 node-v22.11.0'),
    ).toBe('19.1.1');
  });

  it('preserves non-semver version strings gracefully', () => {
    expect(formatCompactAdapterVersion('Custom CLI', 'nightly-build')).toBe('nightly-build');
  });
});

describe('writeTextToClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(writeTextToClipboard('http://127.0.0.1:4321/')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:4321/');
  });

  it('falls back to textarea execCommand when clipboard API rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const fakeTextarea = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
    };
    vi.stubGlobal('document', {
      body: {
        appendChild: (el: unknown) => appended.push(el),
        removeChild: (el: unknown) => removed.push(el),
      },
      createElement: vi.fn(() => fakeTextarea),
      execCommand: vi.fn(() => true),
    });

    await expect(writeTextToClipboard('secret-copy')).resolves.toBe(true);
    expect(fakeTextarea.value).toBe('secret-copy');
    expect(appended).toHaveLength(1);
    expect(removed).toHaveLength(1);
  });

  it('returns false safely when neither clipboard API nor document is available', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);

    await expect(writeTextToClipboard('hello')).resolves.toBe(false);
  });
});
