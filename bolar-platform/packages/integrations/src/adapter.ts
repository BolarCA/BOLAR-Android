/**
 * Provider adapter contract (blueprint p299, Day 56).
 * Domain services depend on adapters, never on SDKs directly. Every adapter declares its mode and
 * validates configuration up front; mock and sandbox adapters are mandatory before production.
 */
export type AdapterMode = 'mock' | 'sandbox' | 'production';

export interface AdapterRequestContext {
  requestId: string;
  tenantOrgId: string | null;
  actorId: string | null;
  /** Idempotency key for the external call (payments, envelopes, notifications). */
  idempotencyKey?: string;
}

export interface WebhookEvent<T = unknown> {
  provider: string;
  externalId: string;
  type: string;
  payload: T;
  signatureOk: boolean;
  receivedAt: string;
}

export interface ProviderAdapter<Request, Response> {
  readonly name: string;
  readonly mode: AdapterMode;
  validateConfig(): Promise<void>;
  execute(input: Request, ctx: AdapterRequestContext): Promise<Response>;
  verifyWebhook?(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent>;
}

export class AdapterConfigError extends Error {
  constructor(adapter: string, message: string) {
    super(`[${adapter}] ${message}`);
    this.name = 'AdapterConfigError';
  }
}

export class AdapterCallError extends Error {
  constructor(public readonly adapter: string, message: string, public readonly retryable: boolean, public readonly inner?: unknown) {
    super(`[${adapter}] ${message}`);
    this.name = 'AdapterCallError';
  }
}

/** Resolve the adapter mode from env with a safe default of mock; production outside NODE_ENV=production is refused. */
export function modeFromEnv(envKey: string, env: NodeJS.ProcessEnv = process.env): AdapterMode {
  const v = (env[envKey] ?? 'mock') as AdapterMode;
  if (!['mock', 'sandbox', 'production'].includes(v)) throw new AdapterConfigError(envKey, `invalid mode ${v}`);
  if (v === 'production' && env.NODE_ENV !== 'production') throw new AdapterConfigError(envKey, 'production mode is not allowed outside production');
  return v;
}

export function requireEnv(adapter: string, env: NodeJS.ProcessEnv, keys: string[]): void {
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) throw new AdapterConfigError(adapter, `missing configuration: ${missing.join(', ')}`);
}

/**
 * Retry with exponential backoff for retryable adapter errors. Only an `AdapterCallError` flagged `retryable` is retried:
 * unknown errors (a JSON parse failure on an HTML 502, a programming error) are not, because re-sending a POST that
 * may already have reached the provider can duplicate charges, refunds or envelopes.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: { attempts?: number; baseMs?: number; onRetry?: (attempt: number, err: unknown) => void } = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const baseMs = opts.baseMs ?? 200;
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retryable = err instanceof AdapterCallError ? err.retryable : false;
      if (!retryable || i === attempts) throw err;
      opts.onRetry?.(i, err);
      await new Promise((r) => setTimeout(r, baseMs * 2 ** (i - 1)));
    }
  }
  throw lastErr;
}

/** Default hard timeout for every outbound provider call; a hung provider must never pin a worker or request. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;

export interface ProviderResponse<T> { ok: boolean; status: number; json: T | null; text: string; headers: Headers }

/**
 * Outbound HTTP call to a provider with a hard timeout (`AbortSignal.timeout`). Network failures, timeouts, 429s and
 * 5xx responses are raised as retryable `AdapterCallError`s; a 2xx that is not JSON is a non-retryable error (the
 * provider answered, so the request must not be replayed). Other non-2xx responses are returned for the adapter to
 * interpret (Stripe's 402 card_declined carries a JSON `error` the domain treats as a failed charge, not an outage).
 */
export async function providerFetch<T = unknown>(adapter: string, url: string, init: RequestInit = {}, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<ProviderResponse<T>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS) });
  } catch (err) {
    const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    throw new AdapterCallError(adapter, `request to provider failed (${reason})`, true, err);
  }
  const text = await res.text().catch(() => '');
  let json: T | null = null;
  if (text) {
    try { json = JSON.parse(text) as T; } catch { json = null; }
  }
  if (res.status >= 500 || res.status === 429) throw new AdapterCallError(adapter, `provider returned HTTP ${res.status}`, true, { status: res.status, body: text.slice(0, 500) });
  if (res.ok && text && json === null) throw new AdapterCallError(adapter, `provider returned a non-JSON HTTP ${res.status} response`, false, { status: res.status, body: text.slice(0, 500) });
  return { ok: res.ok, status: res.status, json, text, headers: res.headers };
}

/** Deterministic idempotency key for a provider call when the caller did not supply one: stable across retries of the same request. */
export async function derivedIdempotencyKey(ctx: AdapterRequestContext, scope: string, input: unknown): Promise<string> {
  if (ctx.idempotencyKey) return ctx.idempotencyKey;
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(`${ctx.requestId}:${ctx.tenantOrgId ?? ''}:${scope}:${JSON.stringify(input)}`).digest('hex');
}

/**
 * Webhook signing secret for a mock adapter. Mock secrets are public constants in the source, so they are only acceptable
 * where the mock is a stand-in: when a real secret is configured it is used instead, and in production the mock refuses to
 * start without one so a forgotten `*_MODE` never leaves a webhook route that accepts forged events.
 */
export function mockWebhookSecret(adapter: string, env: NodeJS.ProcessEnv, keys: string[], fallback: string): string {
  const configured = keys.map((k) => env[k]).find((v) => v && v.trim().length > 0);
  if (configured) return configured;
  if (env.NODE_ENV === 'production') throw new AdapterConfigError(adapter, `mock mode in production requires ${keys.join(' or ')} to be set (the built-in mock webhook secret is public)`);
  return fallback;
}

/** Constant-time HMAC signature check used by webhook verifiers. */
export async function verifyHmacSignature(secret: string, body: string, signature: string, algo: 'sha256' = 'sha256'): Promise<boolean> {
  const { createHmac, timingSafeEqual } = await import('node:crypto');
  const expected = createHmac(algo, secret).update(body).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.replace(/^sha256=/, ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Records of outbound calls kept by mock adapters so tests can assert on them without network. */
export class CallLog<T = unknown> {
  readonly calls: { at: string; input: T; ctx: AdapterRequestContext }[] = [];
  record(input: T, ctx: AdapterRequestContext): void {
    this.calls.push({ at: new Date().toISOString(), input, ctx });
  }
  clear(): void {
    this.calls.length = 0;
  }
}
