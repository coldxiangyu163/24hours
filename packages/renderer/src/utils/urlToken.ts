/**
 * Pure URL token extraction & address-bar stripping helper.
 *
 * Extracts an authentication token from either `?token=...` or `#token=...`
 * (including multi-parameter hash fragments like `#foo=1&token=secret&bar=2`),
 * while preserving all unrelated query parameters and hash anchors cleanly so
 * the caller can persist the token and immediately call `history.replaceState`
 * to erase the secret from the browser address bar and history.
 */
export interface ExtractedUrlTokenResult {
  token: string | null;
  cleanedUrl: string;
}

const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const HASH_TOKEN_PARAM_RE = /(?:^|&)token(?:=|&|$)/;

export function extractAndStripUrlToken(href: string): ExtractedUrlTokenResult {
  if (!href || typeof href !== 'string') {
    return { token: null, cleanedUrl: href ?? '' };
  }

  const isAbsolute = HAS_SCHEME_RE.test(href);
  let parsed: URL;
  try {
    parsed = isAbsolute ? new URL(href) : new URL(href, 'http://placeholder.invalid');
  } catch {
    return { token: null, cleanedUrl: href };
  }

  let extractedToken: string | null = null;
  let mutated = false;

  // 1. Check query string (?token=...)
  if (parsed.searchParams.has('token')) {
    const rawQueryToken = parsed.searchParams.get('token');
    if (rawQueryToken && rawQueryToken.trim().length > 0) {
      extractedToken = rawQueryToken.trim();
    }
    parsed.searchParams.delete('token');
    mutated = true;
  }

  // 2. Check hash fragment (#token=... or #foo=1&token=secret&bar=2)
  if (parsed.hash.length > 1) {
    const rawHash = parsed.hash.slice(1);
    if (HASH_TOKEN_PARAM_RE.test(rawHash)) {
      const hashParams = new URLSearchParams(rawHash);
      if (hashParams.has('token')) {
        const rawHashToken = hashParams.get('token');
        if (!extractedToken && rawHashToken && rawHashToken.trim().length > 0) {
          extractedToken = rawHashToken.trim();
        }
        hashParams.delete('token');
        const nextHash = hashParams.toString();
        parsed.hash = nextHash ? `#${nextHash}` : '';
        mutated = true;
      }
    }
  }

  if (!mutated) {
    return { token: null, cleanedUrl: href };
  }

  const cleanedUrl = isAbsolute
    ? parsed.toString()
    : `${parsed.pathname}${parsed.search}${parsed.hash}`;

  return { token: extractedToken, cleanedUrl };
}
