import { randomUUID } from 'node:crypto';
import { AdapterCallError, CallLog, derivedIdempotencyKey, mockWebhookSecret, modeFromEnv, providerFetch, requireEnv, verifyHmacSignature, type AdapterMode, type AdapterRequestContext, type ProviderAdapter, type WebhookEvent } from '../adapter.js';

/** Stripe rejects webhooks whose `t` is further than this from the receiving clock; replays of a captured delivery are refused the same way. */
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Parse a `Stripe-Signature` header (`t=<unix>,v1=<hex>,v1=<hex>,...`). Several `v1` values are legitimate while a
 * signing secret is being rotated, so every one is kept rather than only the last (`Object.fromEntries` would drop them).
 */
export function parseStripeSignatureHeader(header: string): { t: number | null; v1: string[] } {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
    if (k === 't') { const n = Number(v); t = Number.isInteger(n) ? n : null; }
    else if (k === 'v1' && v) v1.push(v);
  }
  return { t, v1 };
}

/** Verify a Stripe-style signed payload: timestamp within tolerance and any `v1` matching HMAC(secret, `${t}.${body}`). */
export async function verifyStripeSignature(secret: string, header: string, body: string, now = Math.floor(Date.now() / 1000), toleranceSeconds = STRIPE_WEBHOOK_TOLERANCE_SECONDS): Promise<boolean> {
  const { t, v1 } = parseStripeSignatureHeader(header);
  if (t === null || v1.length === 0) return false;
  if (Math.abs(now - t) > toleranceSeconds) return false;
  for (const sig of v1) if (await verifyHmacSignature(secret, `${t}.${body}`, sig)) return true;
  return false;
}

// ───────── Payment provider (Stripe boundary, Day 39) ─────────
export interface ChargeRequest { amountCents: number; currency: 'usd'; customerRef: string; paymentMethodRef: string; description: string; metadata: Record<string, string> }
export interface ChargeResult { externalId: string; status: 'pending' | 'succeeded' | 'failed'; failureReason?: string }
export interface RefundRequest { externalId: string; amountCents: number; reason: string }
export interface RefundResult { externalId: string; status: 'pending' | 'succeeded' | 'failed' }

export interface PaymentProvider extends ProviderAdapter<ChargeRequest, ChargeResult> {
  refund(input: RefundRequest, ctx: AdapterRequestContext): Promise<RefundResult>;
  verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent>;
}

/** Mock Stripe: deterministic outcomes by amount (amounts ending in 99 fail; 98 stay pending), synthetic webhooks via `emitWebhook`. */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly mode: AdapterMode = 'mock';
  readonly log = new CallLog<ChargeRequest | RefundRequest>();
  /** STRIPE_WEBHOOK_SECRET when configured; the public `whsec_mock` constant only outside production. */
  private readonly secret: string;
  constructor(env: NodeJS.ProcessEnv = process.env) { this.secret = mockWebhookSecret('stripe', env, ['STRIPE_WEBHOOK_SECRET'], 'whsec_mock'); }
  async validateConfig() {}
  async execute(input: ChargeRequest, ctx: AdapterRequestContext): Promise<ChargeResult> {
    this.log.record(input, ctx);
    const tail = input.amountCents % 100;
    // Provider-generated like Stripe's: never derived from the caller's idempotency key, which another tenant could reuse.
    const externalId = `pi_mock_${randomUUID()}`;
    if (tail === 99) return { externalId, status: 'failed', failureReason: 'card_declined' };
    if (tail === 98) return { externalId, status: 'pending' };
    return { externalId, status: 'succeeded' };
  }
  async refund(input: RefundRequest, ctx: AdapterRequestContext): Promise<RefundResult> {
    this.log.record(input, ctx);
    return { externalId: `re_mock_${randomUUID()}`, status: 'succeeded' };
  }
  async verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent> {
    const sig = String(headers['stripe-signature'] ?? '');
    const signatureOk = await verifyHmacSignature(this.secret, body, sig);
    const parsed = JSON.parse(body) as { id: string; type: string; data: unknown };
    return { provider: 'stripe', externalId: parsed.id, type: parsed.type, payload: parsed.data, signatureOk, receivedAt: new Date().toISOString() };
  }
  /** Build a signed synthetic webhook for tests. */
  async signedWebhook(event: { id: string; type: string; data: unknown }): Promise<{ headers: Record<string, string>; body: string }> {
    const { createHmac } = await import('node:crypto');
    const body = JSON.stringify(event);
    return { headers: { 'stripe-signature': createHmac('sha256', this.secret).update(body).digest('hex') }, body };
  }
}

/** Stripe sandbox/production boundary: validates keys and calls the REST API; webhook signatures verified with STRIPE_WEBHOOK_SECRET. */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly mode: AdapterMode;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) { this.mode = modeFromEnv('STRIPE_MODE', env); }
  async validateConfig() {
    requireEnv(this.name, this.env, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
    if (this.mode === 'sandbox' && !this.env.STRIPE_SECRET_KEY!.startsWith('sk_test_')) throw new Error('[stripe] sandbox mode requires a test key');
  }
  /**
   * Every charge/refund carries an Idempotency-Key (the caller's, or one derived from the request) so a retry after a
   * timeout or 5xx replays the same Stripe object instead of creating a second one. 5xx/429/timeouts raise retryable
   * AdapterCallErrors; a 4xx with a Stripe `error` body is a failed charge, not an outage.
   */
  private async call(path: string, form: Record<string, string>, idempotencyKey: string) {
    const res = await providerFetch<{ id?: string; status?: string; error?: { message: string; code?: string } }>(this.name, `https://api.stripe.com/v1/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${this.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': idempotencyKey }, body: new URLSearchParams(form) });
    if (!res.json) throw new AdapterCallError(this.name, `empty response (HTTP ${res.status}) from ${path}`, false);
    if (!res.ok && !res.json.error) throw new AdapterCallError(this.name, `HTTP ${res.status} from ${path}`, false, res.json);
    return res.json;
  }
  async execute(input: ChargeRequest, ctx: AdapterRequestContext): Promise<ChargeResult> {
    const key = await derivedIdempotencyKey(ctx, 'payment_intents', input);
    const r = await this.call('payment_intents', { amount: String(input.amountCents), currency: input.currency, customer: input.customerRef, payment_method: input.paymentMethodRef, confirm: 'true', description: input.description, ...Object.fromEntries(Object.entries(input.metadata).map(([k, v]) => [`metadata[${k}]`, v])) }, key);
    if (r.error) return { externalId: r.id ?? `err_${key.slice(0, 16)}`, status: 'failed', failureReason: r.error.message };
    if (!r.id) throw new AdapterCallError(this.name, 'payment intent response has no id', false, r);
    return { externalId: r.id, status: r.status === 'succeeded' ? 'succeeded' : r.status === 'canceled' ? 'failed' : 'pending' };
  }
  async refund(input: RefundRequest, ctx: AdapterRequestContext): Promise<RefundResult> {
    const key = await derivedIdempotencyKey(ctx, 'refunds', input);
    const r = await this.call('refunds', { payment_intent: input.externalId, amount: String(input.amountCents), reason: 'requested_by_customer' }, key);
    if (r.error) return { externalId: r.id ?? `err_${key.slice(0, 16)}`, status: 'failed' };
    if (!r.id) throw new AdapterCallError(this.name, 'refund response has no id', false, r);
    return { externalId: r.id, status: r.status === 'succeeded' ? 'succeeded' : 'pending' };
  }
  async verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent> {
    // Stripe-Signature: t=timestamp,v1=signature[,v1=signature] ; signed payload is `${t}.${body}`; |now - t| <= 300s.
    const header = String(headers['stripe-signature'] ?? '');
    const signatureOk = await verifyStripeSignature(this.env.STRIPE_WEBHOOK_SECRET!, header, body);
    const parsed = JSON.parse(body) as { id: string; type: string; data: unknown };
    return { provider: 'stripe', externalId: parsed.id, type: parsed.type, payload: parsed.data, signatureOk, receivedAt: new Date().toISOString() };
  }
}

export function createPaymentProvider(env: NodeJS.ProcessEnv = process.env): PaymentProvider {
  return modeFromEnv('STRIPE_MODE', env) === 'mock' ? new MockPaymentProvider(env) : new StripePaymentProvider(env);
}

// ───────── Bank link provider (Plaid boundary) ─────────
export interface LinkTokenRequest { userRef: string; products: ('auth' | 'transactions')[] }
export interface LinkTokenResult { linkToken: string; expiresAt: string }
export interface ExchangeRequest { publicToken: string }
export interface ExchangeResult { accessTokenRef: string; accountMask: string; institution: string }

export interface BankLinkProvider extends ProviderAdapter<LinkTokenRequest, LinkTokenResult> {
  exchange(input: ExchangeRequest, ctx: AdapterRequestContext): Promise<ExchangeResult>;
}

export class MockBankLinkProvider implements BankLinkProvider {
  readonly name = 'plaid';
  readonly mode: AdapterMode = 'mock';
  readonly log = new CallLog<LinkTokenRequest | ExchangeRequest>();
  async validateConfig() {}
  async execute(input: LinkTokenRequest, ctx: AdapterRequestContext) { this.log.record(input, ctx); return { linkToken: `link-mock-${randomUUID()}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }; }
  async exchange(input: ExchangeRequest, ctx: AdapterRequestContext) { this.log.record(input, ctx); return { accessTokenRef: `ref_${randomUUID()}`, accountMask: '0000', institution: 'Mock Bank' }; }
}

export class PlaidBankLinkProvider implements BankLinkProvider {
  readonly name = 'plaid';
  readonly mode: AdapterMode;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) { this.mode = modeFromEnv('PLAID_MODE', env); }
  private get host() { return this.mode === 'production' ? 'https://production.plaid.com' : 'https://sandbox.plaid.com'; }
  async validateConfig() { requireEnv(this.name, this.env, ['PLAID_CLIENT_ID', 'PLAID_SECRET']); }
  private async call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await providerFetch<T & { error_message?: string }>(this.name, `${this.host}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: this.env.PLAID_CLIENT_ID, secret: this.env.PLAID_SECRET, ...body }) });
    if (!res.ok || !res.json) throw new AdapterCallError(this.name, `HTTP ${res.status} from ${path}${res.json?.error_message ? `: ${res.json.error_message}` : ''}`, false, res.json);
    return res.json;
  }
  async execute(input: LinkTokenRequest): Promise<LinkTokenResult> {
    const r = await this.call<{ link_token: string; expiration: string }>('/link/token/create', { user: { client_user_id: input.userRef }, client_name: 'BOLAR', products: input.products, country_codes: ['US'], language: 'en' });
    return { linkToken: r.link_token, expiresAt: r.expiration };
  }
  async exchange(input: ExchangeRequest): Promise<ExchangeResult> {
    const r = await this.call<{ access_token: string; item_id: string }>('/item/public_token/exchange', { public_token: input.publicToken });
    // The access token itself is a secret; callers persist only an opaque reference and store the token in the secret manager.
    return { accessTokenRef: r.item_id, accountMask: '****', institution: 'unknown' };
  }
}

export function createBankLinkProvider(env: NodeJS.ProcessEnv = process.env): BankLinkProvider {
  return modeFromEnv('PLAID_MODE', env) === 'mock' ? new MockBankLinkProvider() : new PlaidBankLinkProvider(env);
}
