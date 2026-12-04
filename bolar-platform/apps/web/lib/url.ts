/**
 * URL helpers shared by the login redirect and every screen that renders a user-supplied link.
 * Kept free of React/Next imports so they are unit-testable.
 */

/**
 * Accept a post-login `next` target only when it is a same-origin relative path: a single leading `/`, not `//host`
 * (protocol-relative, which `router.replace` turns into a hard navigation to another origin) and not `/\host`
 * (which browsers normalise to `//host`). Anything else falls back to `fallback`.
 */
export function safeNextPath(next: string | null | undefined, fallback = '/'): string {
  if (!next) return fallback;
  if (!/^\/(?![/\\])/.test(next)) return fallback;
  for (const ch of next) { const code = ch.charCodeAt(0); if (code < 0x20 || code === 0x7f) return fallback; } // no control characters
  try {
    const url = new URL(next, 'https://bolar.invalid');
    if (url.origin !== 'https://bolar.invalid') return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch { return fallback; }
}

export interface SafeHttpLink { href: string; host: string }

/**
 * Only http(s) URLs are rendered as hrefs. The compliance contract enforces the same rule, but older rows, evaluation
 * evidence copies and anything the API has not re-validated must not become a `javascript:` link in a reviewer's browser.
 */
export function safeHttpLink(value: string | null | undefined): SafeHttpLink | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    return { href: url.href, host: url.hostname };
  } catch { return null; }
}
