/** Log/notification redaction: never emit emails, phones, SSNs, account numbers, or tokens in logs. */
const PATTERNS: [RegExp, string][] = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b\d{3}-\d{2}-\d{4}\b/g, '[ssn]'],
  [/\b(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}\b/g, '[phone]'],
  [/\b\d{9,18}\b/g, '[number]'],
  [/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[token]'],
];
export function redactText(input: string): string {
  return PATTERNS.reduce((s, [re, rep]) => s.replace(re, rep), input);
}

/**
 * Keys whose values are replaced by `[redacted]` in audit/log payloads. A key matches when it equals one of these
 * (case-insensitive) or ends with one at a word boundary (`subjectEmail`, `routing_number`), so counters such as
 * `inputTokens` or flags such as `emailVerified` are kept.
 */
export const DEFAULT_SENSITIVE_KEYS: readonly string[] = [
  'password', 'passwordHash', 'ssn', 'ssnLast4', 'ssn_last4', 'token', 'tokenHash', 'accessToken', 'refreshToken', 'secret', 'secretKey', 'apiKey', 'api_key',
  'authorization', 'accountNumber', 'routingNumber', 'cardNumber', 'pan', 'cvc', 'cvv', 'email', 'emailAddress', 'phone', 'phoneNumber', 'dateOfBirth', 'dob', 'birthDate',
];

/** Split `routingNumber`, `routing_number`, `ssnLast4` into lower-case words so camelCase and snake_case keys compare alike. */
function words(key: string): string[] {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_.\-]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/** Exact or suffix-at-word-boundary match of a payload key against a sensitive key name. */
export function isSensitiveKey(key: string, sensitiveKeys: readonly string[] = DEFAULT_SENSITIVE_KEYS): boolean {
  const kw = words(key);
  if (kw.length === 0) return false;
  for (const s of sensitiveKeys) {
    const sw = words(s);
    if (sw.length === 0 || sw.length > kw.length) continue;
    const offset = kw.length - sw.length;
    if (sw.every((w, i) => kw[offset + i] === w)) return true;
  }
  return false;
}

/** Values that must pass through untouched: Dates, binary views and other class instances (Decimal, URL, ...) serialize themselves. */
function isPlainContainer(v: object): boolean {
  if (Array.isArray(v)) return true;
  const proto = Object.getPrototypeOf(v) as object | null;
  return proto === Object.prototype || proto === null;
}

export function redactObject<T>(obj: T, sensitiveKeys: readonly string[] = DEFAULT_SENSITIVE_KEYS): T {
  if (obj === null || typeof obj !== 'object') return obj;
  if (obj instanceof Date || ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer || !isPlainContainer(obj)) return obj;
  if (Array.isArray(obj)) return obj.map((v) => redactObject(v, sensitiveKeys)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k, sensitiveKeys) ? '[redacted]' : redactObject(v, sensitiveKeys);
  }
  return out as T;
}
