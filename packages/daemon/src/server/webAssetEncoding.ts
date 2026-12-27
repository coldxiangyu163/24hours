import { createReadStream } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import { constants, createBrotliCompress, createGzip } from 'node:zlib';

type Encoding = 'br' | 'gzip' | 'identity';

/** Only negotiate for static script and stylesheet assets. Dynamic HTML,
 * authentication responses and API data never run through these streams. */
export function webAssetEncoding(header: string | undefined, size: number): Encoding | null {
  if (!header?.trim()) return 'identity';
  const weights = new Map<string, number>();
  for (const value of header.toLowerCase().split(',')) {
    const [name, ...params] = value.trim().split(/\s*;\s*/);
    if (!name || !['br', 'gzip', '*', 'identity'].includes(name)) continue;
    const quality = params.length === 0 ? 1 : params.length === 1
      ? Number(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?|\.\d{1,3})$/.exec(params[0]!)?.[1] ?? 0)
      : 0;
    weights.set(name, quality);
  }
  const wildcard = weights.get('*');
  const br = weights.get('br') ?? wildcard ?? 0;
  const gzip = weights.get('gzip') ?? wildcard ?? 0;
  const identity = weights.get('identity') ?? (wildcard === 0 ? 0 : 1);
  if (identity > 0 && (size < 1024 || (weights.has('identity') && identity > Math.max(br, gzip)))) return 'identity';
  if (br > 0 && br >= gzip) return 'br';
  if (gzip > 0) return 'gzip';
  return identity > 0 ? 'identity' : null;
}

export function streamWebAsset(path: string, encoding: Encoding, res: ServerResponse): void {
  // Propagate backpressure and close both the file and compressor on a
  // cancelled navigation. No copy of a whole bundle is held in the daemon.
  const finish = (error: NodeJS.ErrnoException | null) => {
    if (error && !res.destroyed) res.destroy(error);
  };
  const source = createReadStream(path);
  if (encoding === 'identity') {
    pipeline(source, res, finish);
    return;
  }
  const compressor = encoding === 'br'
    ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    : createGzip({ level: 5 });
  pipeline(source, compressor, res, finish);
}
