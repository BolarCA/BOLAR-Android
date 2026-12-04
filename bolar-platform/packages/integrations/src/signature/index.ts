import { createSign, randomUUID } from 'node:crypto';
import { AdapterCallError, AdapterConfigError, CallLog, mockWebhookSecret, modeFromEnv, providerFetch, requireEnv, verifyHmacSignature, type AdapterMode, type AdapterRequestContext, type ProviderAdapter, type WebhookEvent } from '../adapter.js';

// ───────── E-signature provider (DocuSign boundary, Day 57) ─────────
export interface EnvelopeRequest { documentName: string; documentBase64: string; recipients: { name: string; email: string; role: string }[]; metadata: Record<string, string> }
export interface EnvelopeResult { externalId: string; status: 'created' | 'sent' }
export type EnvelopeStatus = 'created' | 'sent' | 'delivered' | 'completed' | 'declined' | 'voided';

export interface SignatureProvider extends ProviderAdapter<EnvelopeRequest, EnvelopeResult> {
  getStatus(externalId: string, ctx: AdapterRequestContext): Promise<EnvelopeStatus>;
  void(externalId: string, reason: string, ctx: AdapterRequestContext): Promise<void>;
  verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent>;
}

export class MockSignatureProvider implements SignatureProvider {
  readonly name = 'docusign';
  readonly mode: AdapterMode = 'mock';
  readonly log = new CallLog<EnvelopeRequest | string>();
  readonly statuses = new Map<string, EnvelopeStatus>();
  /** DOCUSIGN_WEBHOOK_SECRET (or the HMAC key) when configured; the public `ds_mock_hmac` constant only outside production. */
  private readonly secret: string;
  constructor(env: NodeJS.ProcessEnv = process.env) { this.secret = mockWebhookSecret('docusign', env, ['DOCUSIGN_WEBHOOK_SECRET', 'DOCUSIGN_HMAC_KEY'], 'ds_mock_hmac'); }
  async validateConfig() {}
  private readonly tenants = new Map<string, string | null>();
  async execute(input: EnvelopeRequest, ctx: AdapterRequestContext): Promise<EnvelopeResult> {
    this.log.record(input, ctx);
    const externalId = `env_mock_${randomUUID()}`;
    this.statuses.set(externalId, 'sent');
    this.tenants.set(externalId, input.metadata?.tenantOrgId ?? ctx.tenantOrgId ?? null);
    return { externalId, status: 'sent' };
  }
  async getStatus(externalId: string, _ctx?: AdapterRequestContext) { return this.statuses.get(externalId) ?? 'created'; }
  async void(externalId: string, reason: string, ctx: AdapterRequestContext) { this.log.record(reason, ctx); this.statuses.set(externalId, 'voided'); }
  async verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent> {
    const sig = String(headers['x-docusign-signature-1'] ?? '');
    const signatureOk = await verifyHmacSignature(this.secret, body, sig);
    const parsed = JSON.parse(body) as { event: string; data: { envelopeId: string; envelopeSummary?: { status: string } } };
    return { provider: 'docusign', externalId: `${parsed.data.envelopeId}:${parsed.event}`, type: parsed.event, payload: parsed.data, signatureOk, receivedAt: new Date().toISOString() };
  }
  async signedWebhook(envelopeId: string, event: 'envelope-sent' | 'envelope-delivered' | 'envelope-completed' | 'envelope-declined' | 'envelope-voided'): Promise<{ headers: Record<string, string>; body: string }> {
    const { createHmac } = await import('node:crypto');
    // Echo the tenant like DocuSign Connect does with our custom field, so the API can cross-check the envelope's org.
    const tenantOrgId = this.tenants.get(envelopeId) ?? null;
    const body = JSON.stringify({ event, data: { envelopeId, ...(tenantOrgId ? { tenantOrgId } : {}), envelopeSummary: { status: event.replace('envelope-', ''), ...(tenantOrgId ? { customFields: { textCustomFields: [{ name: 'tenantOrgId', value: tenantOrgId }] } } : {}) } } });
    this.statuses.set(envelopeId, event.replace('envelope-', '') as EnvelopeStatus);
    return { headers: { 'x-docusign-signature-1': createHmac('sha256', this.secret).update(body).digest('hex') }, body };
  }
}

/** Decode the `exp` claim of a JWT-shaped token without verifying it (DocuSign access tokens are opaque to us otherwise). */
function jwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch { return null; }
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

interface DocuSignError { errorCode?: string; message?: string }

/**
 * DocuSign eSignature REST boundary. Sandbox uses demo.docusign.net / account-d.docusign.com. Authentication is either the
 * JWT grant (DOCUSIGN_INTEGRATION_KEY + DOCUSIGN_USER_ID + DOCUSIGN_PRIVATE_KEY, RS256; the token is cached and renewed
 * before it expires) or a static DOCUSIGN_ACCESS_TOKEN, which `validateConfig` refuses when it has already expired.
 * Every provider error is surfaced as an AdapterCallError (retryable only for 5xx/429/timeouts) so a rejected envelope
 * can never be recorded as "sent" with no id.
 */
export class DocuSignSignatureProvider implements SignatureProvider {
  readonly name = 'docusign';
  readonly mode: AdapterMode;
  private token: { value: string; expiresAt: number } | null = null;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) { this.mode = modeFromEnv('DOCUSIGN_MODE', env); }
  private get host() { return this.env.DOCUSIGN_BASE_URL || (this.mode === 'production' ? 'https://na3.docusign.net' : 'https://demo.docusign.net'); }
  private get authHost() { return this.mode === 'production' ? 'https://account.docusign.com' : 'https://account-d.docusign.com'; }
  private get usesJwtGrant() { return Boolean(this.env.DOCUSIGN_INTEGRATION_KEY || this.env.DOCUSIGN_USER_ID || this.env.DOCUSIGN_PRIVATE_KEY); }

  async validateConfig() {
    requireEnv(this.name, this.env, ['DOCUSIGN_ACCOUNT_ID', 'DOCUSIGN_HMAC_KEY']);
    if (this.usesJwtGrant) {
      requireEnv(this.name, this.env, ['DOCUSIGN_INTEGRATION_KEY', 'DOCUSIGN_USER_ID', 'DOCUSIGN_PRIVATE_KEY']);
      return;
    }
    requireEnv(this.name, this.env, ['DOCUSIGN_ACCESS_TOKEN']);
    const exp = jwtExpiry(this.env.DOCUSIGN_ACCESS_TOKEN!);
    if (exp !== null && exp * 1000 <= Date.now()) throw new AdapterConfigError(this.name, 'DOCUSIGN_ACCESS_TOKEN has expired; configure the JWT grant (DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID, DOCUSIGN_PRIVATE_KEY) or rotate the token');
  }

  /** RS256 JWT grant (DocuSign "JWT Grant" flow); the access token is cached until shortly before its expiry. */
  private async accessToken(): Promise<string> {
    if (!this.usesJwtGrant) return this.env.DOCUSIGN_ACCESS_TOKEN!;
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({ iss: this.env.DOCUSIGN_INTEGRATION_KEY, sub: this.env.DOCUSIGN_USER_ID, aud: new URL(this.authHost).host, iat: now, exp: now + 3600, scope: 'signature impersonation' }));
    const privateKey = this.env.DOCUSIGN_PRIVATE_KEY!.replace(/\\n/g, '\n');
    const signature = base64url(createSign('RSA-SHA256').update(`${header}.${claims}`).sign(privateKey));
    const res = await providerFetch<{ access_token?: string; expires_in?: number; error?: string; error_description?: string }>(this.name, `${this.authHost}/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }),
    });
    if (!res.ok || !res.json?.access_token) throw new AdapterCallError(this.name, `JWT grant failed (HTTP ${res.status}${res.json?.error ? `, ${res.json.error}` : ''})`, false, res.json);
    this.token = { value: res.json.access_token, expiresAt: Date.now() + (res.json.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  private async call<T extends object>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.accessToken();
    const res = await providerFetch<T & DocuSignError>(this.name, `${this.host}/restapi/v2.1/accounts/${this.env.DOCUSIGN_ACCOUNT_ID}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) {
      if (res.status === 401) this.token = null; // force a fresh grant on the next call
      throw new AdapterCallError(this.name, `${method} ${path} failed (HTTP ${res.status}${res.json?.errorCode ? `, ${res.json.errorCode}` : ''}${res.json?.message ? `: ${res.json.message}` : ''})`, false, res.json);
    }
    if (res.json?.errorCode) throw new AdapterCallError(this.name, `${method} ${path} rejected (${res.json.errorCode}${res.json.message ? `: ${res.json.message}` : ''})`, false, res.json);
    return (res.json ?? {}) as T;
  }
  async execute(input: EnvelopeRequest): Promise<EnvelopeResult> {
    const r = await this.call<{ envelopeId?: string; status?: string }>('POST', '/envelopes', {
      emailSubject: `Please sign: ${input.documentName}`, status: 'sent',
      documents: [{ documentBase64: input.documentBase64, name: input.documentName, fileExtension: 'pdf', documentId: '1' }],
      recipients: { signers: input.recipients.map((r, i) => ({ email: r.email, name: r.name, recipientId: String(i + 1), roleName: r.role, routingOrder: String(i + 1) })) },
      customFields: { textCustomFields: Object.entries(input.metadata).map(([name, value]) => ({ name, value })) },
    });
    if (!r.envelopeId) throw new AdapterCallError(this.name, 'envelope was not created (no envelopeId in the response)', false, r);
    return { externalId: r.envelopeId, status: r.status === 'created' ? 'created' : 'sent' };
  }
  async getStatus(externalId: string): Promise<EnvelopeStatus> {
    const r = await this.call<{ status?: string }>('GET', `/envelopes/${encodeURIComponent(externalId)}`);
    return (r.status as EnvelopeStatus | undefined) ?? 'created';
  }
  async void(externalId: string, reason: string) { await this.call('PUT', `/envelopes/${encodeURIComponent(externalId)}`, { status: 'voided', voidedReason: reason }); }
  async verifyWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookEvent> {
    const sig = String(headers['x-docusign-signature-1'] ?? '');
    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const expected = createHmac('sha256', this.env.DOCUSIGN_HMAC_KEY!).update(body).digest('base64');
    const signatureOk = expected.length === sig.length && timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
    const parsed = JSON.parse(body) as { event: string; data: { envelopeId: string } };
    return { provider: 'docusign', externalId: `${parsed.data.envelopeId}:${parsed.event}`, type: parsed.event, payload: parsed.data, signatureOk, receivedAt: new Date().toISOString() };
  }
}

export function createSignatureProvider(env: NodeJS.ProcessEnv = process.env): SignatureProvider {
  return modeFromEnv('DOCUSIGN_MODE', env) === 'mock' ? new MockSignatureProvider(env) : new DocuSignSignatureProvider(env);
}
