import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import {
  AdapterCallError, AdapterConfigError, DocuSignSignatureProvider, LocalStorageAdapter, MockPaymentProvider, MockSignatureProvider, StripePaymentProvider,
  deriveStorageSigningKey, mockWebhookSecret, parseStripeSignatureHeader, planFromMessage, providerFetch, verifyStripeSignature, withRetry,
} from '../index.js';

const ctx = { requestId: 'req_1', tenantOrgId: 'org_1', actorId: 'u_1' };
const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const headerOf = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe('withRetry (pass 2C #13)', () => {
  it('does not retry unknown errors such as a JSON parse failure', async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new SyntaxError('Unexpected token <'); }, { baseMs: 1 })).rejects.toThrow(/Unexpected token/);
    expect(n).toBe(1);
  });
  it('still retries retryable adapter errors', async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new AdapterCallError('t', 'down', true); }, { baseMs: 1, attempts: 2 })).rejects.toThrow(/down/);
    expect(n).toBe(2);
  });
});

describe('providerFetch (pass 2C #13)', () => {
  it('passes a timeout signal and maps aborts to retryable errors', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const err = new Error('The operation was aborted due to timeout'); err.name = 'TimeoutError';
      throw err;
    });
    await expect(providerFetch('t', 'https://x.test', {}, { fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toMatchObject({ name: 'AdapterCallError', retryable: true });
  });
  it('treats 5xx and 429 as retryable, a 2xx HTML body as a non-retryable error and returns other non-2xx for interpretation', async () => {
    const f = (res: Response) => ({ fetchImpl: (async () => res) as unknown as typeof fetch });
    await expect(providerFetch('t', 'https://x.test', {}, f(new Response('<html>502</html>', { status: 502 })))).rejects.toMatchObject({ retryable: true });
    await expect(providerFetch('t', 'https://x.test', {}, f(jsonResponse(429, {})))).rejects.toMatchObject({ retryable: true });
    await expect(providerFetch('t', 'https://x.test', {}, f(new Response('<html>ok</html>', { status: 200 })))).rejects.toMatchObject({ retryable: false });
    const r = await providerFetch<{ error: { message: string } }>('t', 'https://x.test', {}, f(jsonResponse(402, { error: { message: 'card_declined' } })));
    expect(r.ok).toBe(false);
    expect(r.json?.error.message).toBe('card_declined');
    const empty = await providerFetch('t', 'https://x.test', {}, f(new Response(null, { status: 202 })));
    expect(empty.ok).toBe(true);
    expect(empty.json).toBeNull();
  });
});

describe('Stripe adapter (pass 2C #9, #13, #19)', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('mock webhook secret comes from STRIPE_WEBHOOK_SECRET and the public constant is refused in production', async () => {
    const configured = new MockPaymentProvider({ STRIPE_WEBHOOK_SECRET: 'whsec_real', NODE_ENV: 'production' });
    const { headers, body } = await configured.signedWebhook({ id: 'evt_1', type: 'payment_intent.succeeded', data: {} });
    expect(headers['stripe-signature']).toBe(createHmac('sha256', 'whsec_real').update(body).digest('hex'));
    expect(() => new MockPaymentProvider({ NODE_ENV: 'production' })).toThrow(AdapterConfigError);
    expect(mockWebhookSecret('x', { NODE_ENV: 'test' }, ['X_SECRET'], 'fallback')).toBe('fallback');
  });
  it('rejects stale timestamps and accepts any matching v1 during a secret rotation', async () => {
    const secret = 'whsec_test';
    const body = '{"id":"evt_1"}';
    const now = 1_700_000_000;
    const sign = (t: number, s = secret) => createHmac('sha256', s).update(`${t}.${body}`).digest('hex');
    expect(parseStripeSignatureHeader(`t=${now},v1=aaa,v1=bbb,v0=zzz`)).toEqual({ t: now, v1: ['aaa', 'bbb'] });
    expect(await verifyStripeSignature(secret, `t=${now},v1=${sign(now)}`, body, now)).toBe(true);
    expect(await verifyStripeSignature(secret, `t=${now - 301},v1=${sign(now - 301)}`, body, now)).toBe(false);
    expect(await verifyStripeSignature(secret, `t=${now + 301},v1=${sign(now + 301)}`, body, now)).toBe(false);
    expect(await verifyStripeSignature(secret, `t=${now},v1=${sign(now, 'old_secret')},v1=${sign(now)}`, body, now)).toBe(true);
    expect(await verifyStripeSignature(secret, `t=${now},v1=${sign(now, 'old_secret')}`, body, now)).toBe(false);
    expect(await verifyStripeSignature(secret, `v1=${sign(now)}`, body, now)).toBe(false);
  });
  it('always sends an Idempotency-Key, turns a declined card into a failed charge and a 502 into a retryable error', async () => {
    const seen: RequestInit[] = [];
    let next = () => jsonResponse(402, { error: { message: 'Your card was declined.', code: 'card_declined' } });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => { seen.push(init); return next(); });
    const p = new StripePaymentProvider({ STRIPE_MODE: 'sandbox', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'w' });
    const charge = { amountCents: 100, currency: 'usd' as const, customerRef: 'cus_1', paymentMethodRef: 'pm_1', description: 'rent', metadata: {} };
    const declined = await p.execute(charge, ctx);
    expect(declined).toMatchObject({ status: 'failed', failureReason: 'Your card was declined.' });
    const key = headerOf(seen[0]!, 'Idempotency-Key');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    // the derived key is stable for the same request and input (a retry replays the same intent) and differs per request
    await p.execute(charge, ctx);
    expect(headerOf(seen[1]!, 'Idempotency-Key')).toBe(key);
    await p.execute(charge, { ...ctx, requestId: 'req_2' });
    expect(headerOf(seen[2]!, 'Idempotency-Key')).not.toBe(key);
    next = () => new Response('<html>Bad gateway</html>', { status: 502 });
    await expect(p.execute(charge, { ...ctx, idempotencyKey: 'caller-key' })).rejects.toMatchObject({ name: 'AdapterCallError', retryable: true });
    expect(headerOf(seen.at(-1)!, 'Idempotency-Key')).toBe('caller-key');
    next = () => jsonResponse(200, { id: 'pi_1', status: 'succeeded' });
    expect(await p.execute(charge, ctx)).toEqual({ externalId: 'pi_1', status: 'succeeded' });
  });
});

describe('DocuSign adapter (pass 2C #9, #12)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const env = { DOCUSIGN_MODE: 'sandbox', DOCUSIGN_ACCOUNT_ID: 'acct', DOCUSIGN_ACCESS_TOKEN: 'static-token', DOCUSIGN_HMAC_KEY: 'hmac' };
  const envelope = { documentName: 'lease.pdf', documentBase64: 'JVBERi0=', recipients: [{ name: 'T', email: 't@x.test', role: 'tenant' }], metadata: { leaseId: 'l1' } };
  it('mock webhook secret is configurable and refused-by-default in production', async () => {
    const m = new MockSignatureProvider({ DOCUSIGN_WEBHOOK_SECRET: 'ds_real' });
    const wh = await m.signedWebhook('env_1', 'envelope-completed');
    expect(wh.headers['x-docusign-signature-1']).toBe(createHmac('sha256', 'ds_real').update(wh.body).digest('hex'));
    expect((await m.verifyWebhook(wh.headers, wh.body)).signatureOk).toBe(true);
    expect(() => new MockSignatureProvider({ NODE_ENV: 'production' })).toThrow(/public/);
  });
  it('refuses an expired static token at validateConfig and accepts the JWT grant configuration', async () => {
    const expired = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 10 })).toString('base64url')}.sig`;
    await expect(new DocuSignSignatureProvider({ ...env, DOCUSIGN_ACCESS_TOKEN: expired }).validateConfig()).rejects.toThrow(/expired/);
    await expect(new DocuSignSignatureProvider(env).validateConfig()).resolves.toBeUndefined();
    await expect(new DocuSignSignatureProvider({ DOCUSIGN_MODE: 'sandbox', DOCUSIGN_ACCOUNT_ID: 'acct', DOCUSIGN_HMAC_KEY: 'h', DOCUSIGN_INTEGRATION_KEY: 'ik' }).validateConfig()).rejects.toThrow(/DOCUSIGN_USER_ID, DOCUSIGN_PRIVATE_KEY/);
  });
  it('surfaces rejected envelopes instead of recording an undefined envelope id', async () => {
    let next = () => jsonResponse(400, { errorCode: 'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT', message: 'The email address for the recipient is invalid.' });
    const seen: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => { seen.push(init); return next(); });
    const p = new DocuSignSignatureProvider(env);
    await expect(p.execute(envelope)).rejects.toMatchObject({ name: 'AdapterCallError', retryable: false });
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    next = () => jsonResponse(201, { status: 'sent' }); // no envelopeId
    await expect(p.execute(envelope)).rejects.toThrow(/no envelopeId/);
    next = () => new Response('<html>502</html>', { status: 502 });
    await expect(p.execute(envelope)).rejects.toMatchObject({ retryable: true });
    next = () => jsonResponse(201, { envelopeId: 'env_42', status: 'sent' });
    expect(await p.execute(envelope)).toEqual({ externalId: 'env_42', status: 'sent' });
  });
});

describe('local storage signatures (pass 2C #18)', () => {
  it('derives a storage-specific key and compares signatures in constant time', () => {
    const root = mkdtempSync(join(tmpdir(), 'bolar-storage-'));
    const s = new LocalStorageAdapter(root, 'jwt-secret', 'http://api');
    const exp = Math.floor(Date.now() / 1000) + 60;
    const sig = s.sign('org1/a.txt', 'GET', exp);
    // not a raw HMAC under the JWT secret
    expect(sig).not.toBe(createHmac('sha256', 'jwt-secret').update(`GET:org1/a.txt:${exp}`).digest('hex'));
    expect(sig).toBe(createHmac('sha256', deriveStorageSigningKey('jwt-secret')).update(`GET:org1/a.txt:${exp}`).digest('hex'));
    expect(s.verify('org1/a.txt', 'GET', exp, sig)).toBe(true);
    expect(s.verify('org1/a.txt', 'GET', exp, sig.slice(0, -1))).toBe(false); // length mismatch must not throw
    expect(s.verify('org1/a.txt', 'GET', exp, `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`)).toBe(false);
    expect(s.verify('org1/a.txt', 'GET', Number.NaN, sig)).toBe(false);
  });
});

describe('Anthropic plan replay (pass 2C #20)', () => {
  it('drops tool_use blocks beyond the kept calls so every replayed tool_use has a tool_result', () => {
    const tool = (id: string) => ({ type: 'tool_use' as const, id, name: 'get_lease', input: { id } });
    const message = { id: 'msg', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'Looking up.' }, tool('a'), tool('b'), tool('c'), tool('d')] } as unknown as Parameters<typeof planFromMessage>[0];
    const plan = planFromMessage(message);
    expect(plan.calls.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    const replay = plan.replay as { type: string; id?: string }[];
    expect(replay.filter((b) => b.type === 'tool_use').map((b) => b.id)).toEqual(['a', 'b', 'c']);
    expect(replay[0]).toMatchObject({ type: 'text' });
    const refused = planFromMessage({ ...message, stop_reason: 'refusal' } as unknown as Parameters<typeof planFromMessage>[0]);
    expect(refused.calls).toEqual([]);
    expect((refused.replay as { type: string }[]).some((b) => b.type === 'tool_use')).toBe(false);
  });
});
