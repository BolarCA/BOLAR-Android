import { errors, systemContext, type RequestContext } from '@bolar/shared';
import { createBankLinkProvider, createPaymentProvider, type BankLinkProvider, type PaymentProvider } from '@bolar/integrations';
import type { Prisma } from '@bolar/db';
import { prisma, tenantDb } from '../../../shared/db.js';
import { audit } from '../../../shared/audit.js';
import { publish } from '../../../shared/events.js';
import { logger } from '../../../logger.js';
import { ACCOUNTS, postJournal, reverseJournal } from '../ledger/service.js';
import { allocationStatus, invoiceInclude, PAYABLE_STATUSES } from '../invoice/service.js';

/**
 * Payments (Day 39). Every payment goes through the PaymentProvider adapter (mock | sandbox | production; never a raw SDK),
 * is persisted with its provider events, and on success allocates to the invoice and posts Cash debit / AR credit.
 * Success/failure application is idempotent so the synchronous result and later webhooks converge on one journal entry.
 */
let paymentProvider: PaymentProvider | null = null;
let bankProvider: BankLinkProvider | null = null;
export function getPaymentProvider(): PaymentProvider { return (paymentProvider ??= createPaymentProvider()); }
export function getBankLinkProvider(): BankLinkProvider { return (bankProvider ??= createBankLinkProvider()); }
/** Tests may swap providers. */
export function setProvidersForTests(p: { payment?: PaymentProvider | null; bank?: BankLinkProvider | null }): void {
  if (p.payment !== undefined) paymentProvider = p.payment;
  if (p.bank !== undefined) bankProvider = p.bank;
}

export const paymentInclude = { invoice: { select: { id: true, number: true, status: true, totalCents: true, paidCents: true, leaseId: true, lease: { select: { propertyId: true } } } }, events: { orderBy: { createdAt: 'asc' as const } } } satisfies Prisma.PaymentInclude;
export type PaymentRow = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

/** Statuses from which (more of) the payment can still be refunded (B-14). */
export const REFUNDABLE_STATUSES = ['succeeded', 'partially_refunded'] as const;

export async function recordPaymentEvent(tenantOrgId: string, paymentId: string | null, provider: string, externalEventId: string, type: string, payload: unknown): Promise<boolean> {
  try {
    await prisma.paymentEvent.create({ data: { tenantOrgId, paymentId, provider, externalEventId, type, payload: (payload ?? {}) as object, processedAt: new Date() } });
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') return false;
    throw err;
  }
}

export interface CreatePaymentInput { invoiceId: string; amountCents: number; method: string; paymentMethodRef: string; idempotencyKey: string; actorKind: 'tenant' | 'staff' }

/**
 * Create and execute a payment. The idempotent replay is answered before any invoice check so a retry after the
 * invoice became `paid` returns the existing payment instead of a 409 (B-29). The remaining balance is computed inside
 * a transaction that locks the invoice row and counts payments still `pending`, so two concurrent submissions cannot
 * both pass the check and overpay the invoice (B-6).
 */
export async function createPayment(ctx: RequestContext, input: CreatePaymentInput): Promise<PaymentRow> {
  const tenantOrgId = ctx.tenantOrgId!;
  const db = tenantDb(ctx);
  const scopedKey = `${tenantOrgId}:${input.idempotencyKey}`;
  const existing = await db.payment.findFirst({ where: { idempotencyKey: scopedKey }, include: paymentInclude });
  if (existing) return existing;
  const inv = await db.invoice.findFirst({ where: { id: input.invoiceId }, include: invoiceInclude });
  if (!inv) throw errors.notFound();
  const provider = getPaymentProvider();
  const payment = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${inv.id} AND "tenantOrgId" = ${tenantOrgId} FOR UPDATE`;
    const fresh = await tx.invoice.findFirst({ where: { id: inv.id, tenantOrgId }, select: { status: true, totalCents: true, paidCents: true, number: true } });
    if (!fresh) throw errors.notFound();
    if (!(PAYABLE_STATUSES as readonly string[]).includes(fresh.status)) throw errors.conflict(`Invoice ${fresh.number} is ${fresh.status} and cannot accept payments`);
    const pending = await tx.payment.aggregate({ where: { tenantOrgId, invoiceId: inv.id, status: 'pending' }, _sum: { amountCents: true } });
    const remaining = fresh.totalCents - fresh.paidCents - (pending._sum.amountCents ?? 0);
    if (input.amountCents > remaining) throw errors.validation([{ path: 'body.amountCents', message: `Amount exceeds the remaining balance of ${Math.max(0, remaining)} cents` }]);
    return tx.payment.create({ data: { tenantOrgId, invoiceId: inv.id, provider: provider.name, method: input.method, status: 'pending', amountCents: input.amountCents, idempotencyKey: scopedKey }, include: paymentInclude });
  });
  await audit(ctx, { action: 'payment.create', resourceType: 'payment', resourceId: payment.id, after: { invoiceId: inv.id, amountCents: input.amountCents, method: input.method, provider: provider.name, actorKind: input.actorKind, paymentMethodRef: '[redacted]' } });
  const result = await provider.execute(
    { amountCents: input.amountCents, currency: 'usd', customerRef: inv.tenantProfileId ?? inv.leaseId, paymentMethodRef: input.paymentMethodRef, description: `Invoice ${inv.number}`, metadata: { invoiceId: inv.id, paymentId: payment.id, tenantOrgId } },
    { requestId: ctx.requestId, tenantOrgId, actorId: ctx.actor?.userId ?? null, idempotencyKey: input.idempotencyKey },
  );
  await db.payment.update({ where: { id: payment.id }, data: { externalId: result.externalId } });
  await recordPaymentEvent(tenantOrgId, payment.id, provider.name, `${result.externalId}:${result.status}`, `payment_intent.${result.status === 'failed' ? 'payment_failed' : result.status}`, { object: { id: result.externalId, amount: input.amountCents, status: result.status, failureReason: result.failureReason ?? null }, source: 'sync' });
  if (result.status === 'succeeded') await applyPaymentSuccess(ctx, payment.id);
  else if (result.status === 'failed') await applyPaymentFailure(ctx, payment.id, result.failureReason ?? 'declined');
  return (await db.payment.findFirst({ where: { id: payment.id }, include: paymentInclude }))!;
}

/**
 * Idempotent and race-safe: the pending -> succeeded transition and the invoice allocation happen in one transaction
 * whose first statement claims the payment row (`updateMany ... WHERE status = 'pending'`). The synchronous provider
 * result and the provider webhook can both call this; only the one that wins the claim allocates, the other skips.
 * A success that arrives after the invoice stopped being payable (voided after a declined attempt, B-5) is never
 * allocated: the payment is parked as `disputed` with the reason, audited as an exception and the event published.
 */
export async function applyPaymentSuccess(ctx: RequestContext, paymentId: string): Promise<'applied' | 'skipped'> {
  const tenantOrgId = ctx.tenantOrgId!;
  const db = tenantDb(ctx);
  const p = await db.payment.findFirst({ where: { id: paymentId }, include: paymentInclude });
  if (!p) throw errors.notFound();
  if (p.status !== 'pending') return 'skipped';
  const applied = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${p.invoiceId} AND "tenantOrgId" = ${tenantOrgId} FOR UPDATE`;
    const inv = await tx.invoice.findFirst({ where: { id: p.invoiceId, tenantOrgId }, include: invoiceInclude });
    if (!inv) throw errors.notFound();
    if (!(PAYABLE_STATUSES as readonly string[]).includes(inv.status)) {
      const parked = await tx.payment.updateMany({ where: { id: p.id, tenantOrgId, status: 'pending' }, data: { status: 'disputed', receivedAt: new Date(), failureReason: `exception: invoice ${inv.number} is ${inv.status}; captured funds need manual review` } });
      return parked.count === 0 ? null : { exception: true as const, inv };
    }
    const claimed = await tx.payment.updateMany({ where: { id: p.id, tenantOrgId, status: 'pending' }, data: { status: 'succeeded', receivedAt: new Date(), failureReason: null } });
    if (claimed.count === 0) return null;
    const paidCents = inv.paidCents + p.amountCents;
    const status = allocationStatus(inv.totalCents, paidCents, inv.dueDate);
    await tx.invoice.update({ where: { id: inv.id }, data: { paidCents, status: status === 'overdue' ? inv.status : status } });
    return { exception: false as const, inv, paidCents, status };
  });
  if (!applied) return 'skipped';
  if (applied.exception) {
    await audit(ctx, { action: 'payment.exception', resourceType: 'payment', resourceId: p.id, outcome: 'error', after: { invoiceStatus: applied.inv.status, amountCents: p.amountCents, reason: 'success_after_invoice_closed' } });
    await publish(ctx, 'payment.exception', { paymentId: p.id, invoiceId: applied.inv.id, invoiceNumber: applied.inv.number, leaseId: applied.inv.leaseId, amountCents: p.amountCents, invoiceStatus: applied.inv.status });
    return 'skipped';
  }
  const { inv, paidCents, status } = applied;
  await postJournal(ctx, {
    sourceType: 'payment', sourceId: p.id, memo: `Payment ${p.id} on ${inv.number}`, idempotencyKey: `payment:${p.id}:succeeded`,
    lines: [{ accountCode: ACCOUNTS.CASH, debitCents: p.amountCents, propertyId: inv.lease.propertyId, memo: inv.number }, { accountCode: ACCOUNTS.AR, creditCents: p.amountCents, propertyId: inv.lease.propertyId, memo: inv.number }],
  });
  await audit(ctx, { action: 'payment.succeeded', resourceType: 'payment', resourceId: p.id, before: { invoiceStatus: inv.status, paidCents: inv.paidCents }, after: { invoiceStatus: status, paidCents, amountCents: p.amountCents } });
  await publish(ctx, 'payment.succeeded', { paymentId: p.id, invoiceId: inv.id, invoiceNumber: inv.number, leaseId: inv.leaseId, tenantProfileId: inv.tenantProfileId, amountCents: p.amountCents, invoiceStatus: status });
  return 'applied';
}

export async function applyPaymentFailure(ctx: RequestContext, paymentId: string, reason: string): Promise<'applied' | 'skipped'> {
  const db = tenantDb(ctx);
  const p = await db.payment.findFirst({ where: { id: paymentId }, include: paymentInclude });
  if (!p) throw errors.notFound();
  if (p.status !== 'pending') return 'skipped';
  const claimed = await prisma.payment.updateMany({ where: { id: p.id, tenantOrgId: ctx.tenantOrgId!, status: 'pending' }, data: { status: 'failed', failureReason: reason } });
  if (claimed.count === 0) return 'skipped';
  await audit(ctx, { action: 'payment.failed', resourceType: 'payment', resourceId: p.id, outcome: 'error', after: { reason, amountCents: p.amountCents } });
  await publish(ctx, 'payment.failed', { paymentId: p.id, invoiceId: p.invoiceId, invoiceNumber: p.invoice.number, leaseId: p.invoice.leaseId, amountCents: p.amountCents, reason });
  return 'applied';
}

/**
 * Refund (approval-gated): approver must differ from whoever recorded the payment. Partial refunds accumulate in
 * `refundedCents` and leave the payment `partially_refunded` until the whole amount is back (B-14). The provider call
 * uses an idempotency key derived from the payment state (`refund:<id>:<refundedSoFar>:<amount>`) so a retry after a
 * crash between the provider and our bookkeeping does not refund twice; the bookkeeping itself is keyed by the provider
 * refund id and claimed with a conditional update, so it applies exactly once.
 */
export async function refundPayment(ctx: RequestContext, paymentId: string, amountCents: number, reason: string): Promise<PaymentRow> {
  const db = tenantDb(ctx);
  const p = await db.payment.findFirst({ where: { id: paymentId }, include: paymentInclude });
  if (!p) throw errors.notFound();
  if (!(REFUNDABLE_STATUSES as readonly string[]).includes(p.status)) throw errors.invalidTransition(p.status, 'refunded');
  const refundable = p.amountCents - p.refundedCents;
  if (amountCents > refundable) throw errors.validation([{ path: 'body.amountCents', message: `Refund exceeds the refundable amount of ${refundable} cents` }]);
  const creator = await prisma.auditLog.findFirst({ where: { tenantOrgId: ctx.tenantOrgId!, action: 'payment.create', resourceId: p.id }, select: { actorId: true } });
  if (creator?.actorId && creator.actorId === ctx.actor!.userId) throw errors.conflict('Refund approver must differ from the user who recorded the payment');
  const provider = getPaymentProvider();
  const result = await provider.refund({ externalId: p.externalId ?? p.id, amountCents, reason }, { requestId: ctx.requestId, tenantOrgId: ctx.tenantOrgId, actorId: ctx.actor?.userId ?? null, idempotencyKey: `refund:${p.id}:${p.refundedCents}:${amountCents}` });
  await recordPaymentEvent(ctx.tenantOrgId!, p.id, provider.name, `${result.externalId}:${result.status}`, 'charge.refunded', { object: { id: result.externalId, payment_intent: p.externalId, amount: amountCents, status: result.status }, reason, source: 'sync' });
  if (result.status === 'failed') throw errors.conflict('Provider rejected the refund');
  const outcome = await applyRefundBookkeeping(ctx, p, amountCents, { ref: result.externalId, memo: `refund: ${reason}` });
  const row = (await db.payment.findFirst({ where: { id: p.id }, include: paymentInclude }))!;
  await audit(ctx, { action: 'payment.refund', resourceType: 'payment', resourceId: p.id, before: { status: p.status, refundedCents: p.refundedCents }, after: { status: row.status, refundedCents: row.refundedCents, amountCents, reason, approvedBy: ctx.actor!.userId, providerRefundId: result.externalId, applied: outcome === 'applied' } });
  return row;
}

/**
 * Ledger and invoice side of a refund, shared by staff refunds and provider-initiated ones (disputes). The journal entry
 * is posted first (idempotent on `payment:<id>:refund:<ref>`; a first full refund mirrors the original payment entry),
 * then one transaction claims the payment row with a conditional update on `refundedCents` and reopens the invoice by
 * the refunded amount. A second delivery of the same provider refund finds nothing to claim and changes nothing.
 * Partial-refund entries do not stamp `reversalOfId`: that link is reserved for the single mirrored reversal (B-13).
 */
async function applyRefundBookkeeping(ctx: RequestContext, p: PaymentRow, amountCents: number, opts: { ref: string; memo: string }): Promise<'applied' | 'skipped'> {
  const tenantOrgId = ctx.tenantOrgId!;
  const original = await prisma.journalEntry.findFirst({ where: { tenantOrgId, idempotencyKey: `payment:${p.id}:succeeded` }, select: { id: true } });
  if (original && p.refundedCents === 0 && amountCents >= p.amountCents) {
    await reverseJournal(ctx, original.id, opts.memo, { allowSystemSources: true });
  } else {
    await postJournal(ctx, {
      sourceType: 'reversal', sourceId: p.id, memo: `Partial refund of payment ${p.id}: ${opts.memo}`, idempotencyKey: `payment:${p.id}:refund:${opts.ref}`,
      lines: [{ accountCode: ACCOUNTS.AR, debitCents: amountCents, propertyId: p.invoice.lease.propertyId, memo: p.invoice.number }, { accountCode: ACCOUNTS.CASH, creditCents: amountCents, propertyId: p.invoice.lease.propertyId, memo: p.invoice.number }],
    });
  }
  return prisma.$transaction(async (tx) => {
    const refundedCents = p.refundedCents + amountCents;
    const status = refundedCents >= p.amountCents ? 'refunded' : 'partially_refunded';
    const claimed = await tx.payment.updateMany({ where: { id: p.id, tenantOrgId, refundedCents: p.refundedCents, status: { in: [...REFUNDABLE_STATUSES] } }, data: { refundedCents, status, failureReason: null } });
    if (claimed.count === 0) return 'skipped';
    const inv = await tx.invoice.findFirst({ where: { id: p.invoiceId, tenantOrgId } });
    if (inv) {
      const paidCents = Math.max(0, inv.paidCents - amountCents);
      await tx.invoice.update({ where: { id: inv.id }, data: { paidCents, status: inv.status === 'void' ? 'void' : allocationStatus(inv.totalCents, paidCents, inv.dueDate) } });
    }
    return 'applied';
  });
}

/** Stripe-shaped webhook mapping. Finds the Payment by provider externalId and converges it; idempotent by status. */
export async function handlePaymentWebhook(event: { provider: string; externalId: string; type: string; payload: unknown }): Promise<'processed' | 'ignored'> {
  const obj = (event.payload as { object?: { id?: string; payment_intent?: string; amount?: number; amount_refunded?: number; last_payment_error?: { message?: string } } } | null)?.object;
  const intentId = event.type === 'charge.refunded' ? obj?.payment_intent ?? obj?.id : obj?.id;
  if (!intentId) return 'ignored';
  const payment = await prisma.payment.findFirst({ where: { provider: event.provider, externalId: intentId }, include: paymentInclude });
  if (!payment) { logger.warn({ externalId: intentId, type: event.type }, 'webhook for unknown payment'); return 'ignored'; }
  const ctx = systemContext(payment.tenantOrgId, `wh_${event.externalId}`);
  await recordPaymentEvent(payment.tenantOrgId, payment.id, payment.provider, event.externalId, event.type, { ...(event.payload as object), source: 'webhook' });
  switch (event.type) {
    case 'payment_intent.succeeded': return (await applyPaymentSuccess(ctx, payment.id)) === 'applied' ? 'processed' : 'ignored';
    case 'payment_intent.payment_failed': return (await applyPaymentFailure(ctx, payment.id, obj?.last_payment_error?.message ?? 'payment_failed')) === 'applied' ? 'processed' : 'ignored';
    case 'charge.refunded': {
      // Provider-initiated refund (e.g. dispute). `amount_refunded` is cumulative on the charge: mirror only the delta
      // we have not already booked, clamped to what is still refundable.
      if (!(REFUNDABLE_STATUSES as readonly string[]).includes(payment.status)) return 'ignored';
      const cumulative = obj?.amount_refunded ?? (obj?.amount !== undefined ? payment.refundedCents + obj.amount : payment.amountCents);
      const delta = Math.min(payment.amountCents - payment.refundedCents, Math.max(0, cumulative - payment.refundedCents));
      if (delta <= 0) return 'ignored';
      const outcome = await applyRefundBookkeeping(ctx, payment, delta, { ref: event.externalId, memo: `provider refund ${event.externalId}` });
      await audit(ctx, { action: 'payment.refund', resourceType: 'payment', resourceId: payment.id, after: { amountCents: delta, via: 'webhook', eventId: event.externalId, applied: outcome === 'applied' } });
      return outcome === 'applied' ? 'processed' : 'ignored';
    }
    default: return 'ignored';
  }
}
