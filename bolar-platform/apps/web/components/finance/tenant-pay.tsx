'use client';
import { useMemo, useState } from 'react';
import { ApiError, newIdempotencyKey } from '@/lib/api-client';
import { fmtCents, fmtDate, isOutstanding, useCreatePayment, useInvoices, usePayments, type InvoiceDto, type PaymentDto } from '@/lib/hooks/finance';
import { Alert, Badge, Button, Card, Drawer, Input, KpiCard, PageHeader, Select, Table } from '@/components/ui';
import { financeTone as statusTone } from '@/lib/hooks/finance';
import { EmptyState, StateView } from '@/components/ui/state-view';

/**
 * Resident "Pay rent" (Day 39): balance from open invoices, a payment-method reference -> POST /payments with an
 * idempotency key, history. Card and bank numbers are never typed into this page: the payment provider's own hosted
 * field tokenizes them and only the resulting reference (`pm_…` / `ba_…`) reaches BOLAR, which keeps the web app out of
 * PCI scope. In mock mode the reference is a sandbox token.
 */
export function TenantPay() {
  const invoices = useInvoices();
  const payments = usePayments();
  const [paying, setPaying] = useState<InvoiceDto | null>(null);
  const outstanding = useMemo(() => (invoices.data?.pages.flatMap((p) => p.items) ?? []).filter((i) => isOutstanding(i.status)).sort((a, b) => a.dueDate.localeCompare(b.dueDate)), [invoices.data]);
  const balance = outstanding.reduce((s, i) => s + i.balanceCents, 0);
  return (
    <>
      <PageHeader title="Pay rent" description="Your current balance across open invoices. Payments run in sandbox mode during the pilot; nothing is charged to a real account." />
      <StateView isLoading={invoices.isLoading} error={invoices.error} data={invoices.data} skeleton="cards" onRetry={() => void invoices.refetch()}>
        {() => (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <KpiCard label="Current balance" value={<span data-testid="tenant-balance" data-cents={balance}>{fmtCents(balance)}</span>} hint={outstanding.length ? `${outstanding.length} open invoice${outstanding.length === 1 ? '' : 's'}` : 'All paid up'} tone={balance ? 'info' : 'success'} />
              <KpiCard label="Next due" value={outstanding[0] ? fmtDate(outstanding[0].dueDate) : '—'} hint={outstanding[0] ? outstanding[0].number : undefined} />
              <div className="flex items-center justify-center rounded-[14px] border border-line bg-surface p-5"><Button className="w-full" disabled={!outstanding[0]} onClick={() => outstanding[0] && setPaying(outstanding[0])}>Pay now</Button></div>
            </div>
            <div className="mt-6">
              {outstanding.length === 0 ? <div data-testid="zero-balance"><EmptyState title="You're all paid up" description="No open invoices. Your next rent invoice appears here when it is issued." /></div> : (
                <Card title="Open invoices">
                  <Table<InvoiceDto> caption="Open invoices" rows={outstanding} columns={[
                    { key: 'number', header: 'Invoice', render: (i) => <div><p className="font-medium">{i.number}</p><p className="text-xs text-muted">{i.propertyName} · Unit {i.unitNumber}</p></div> },
                    { key: 'due', header: 'Due', render: (i) => fmtDate(i.dueDate) },
                    { key: 'balance', header: 'Balance', className: 'text-right', render: (i) => fmtCents(i.balanceCents) },
                    { key: 'status', header: 'Status', render: (i) => <Badge tone={statusTone(i.status)}>{i.status.replace('_', ' ')}</Badge> },
                    { key: 'act', header: '', className: 'text-right', render: (i) => <Button variant="secondary" onClick={() => setPaying(i)} aria-label={`Pay invoice ${i.number}`}>Pay</Button> },
                  ]} />
                </Card>
              )}
            </div>
          </>
        )}
      </StateView>
      <div className="mt-6">
        <Card title="Payment history">
          <StateView isLoading={payments.isLoading} error={payments.error} data={payments.data} isEmpty={(d) => d.pages.every((p) => p.items.length === 0)} empty={{ title: 'No payments yet', description: 'Your payments and their status appear here.' }} onRetry={() => void payments.refetch()}>
            {(d) => (
              <Table<PaymentDto> caption="Payment history" rows={d.pages.flatMap((p) => p.items)} columns={[
                { key: 'when', header: 'Date', render: (p) => fmtDate(p.receivedAt ?? p.createdAt) },
                { key: 'inv', header: 'Invoice', render: (p) => p.invoiceNumber ?? p.invoiceId },
                { key: 'amt', header: 'Amount', className: 'text-right', render: (p) => fmtCents(p.amountCents) },
                { key: 'method', header: 'Method', render: (p) => p.method },
                { key: 'status', header: 'Status', render: (p) => <div><Badge tone={statusTone(p.status)}>{p.status}</Badge>{p.failureReason && <p className="mt-1 text-xs text-danger-600">{p.failureReason}</p>}</div> },
              ]} />
            )}
          </StateView>
        </Card>
      </div>
      <PayDrawer invoice={paying} onClose={() => setPaying(null)} />
    </>
  );
}

/** Sandbox tokens the mock provider accepts; a real provider's hosted field returns the `pm_…` / `ba_…` reference instead. */
const SANDBOX_REFERENCE: Record<'card' | 'ach', string> = { card: 'pm_mock_card_4242', ach: 'ba_mock_6789' };
const REFERENCE_PATTERN = /^(pm|ba|src|tok)_[A-Za-z0-9_]{4,120}$/;

function PayDrawer({ invoice, onClose }: { invoice: InvoiceDto | null; onClose: () => void }) {
  const pay = useCreatePayment();
  const [method, setMethod] = useState<'card' | 'ach'>('card');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState(SANDBOX_REFERENCE.card);
  // One idempotency key per attempt: a retry of the same attempt replays the same payment instead of charging twice.
  // The key is renewed after every failed attempt, because the API refuses a reused key with a different payload.
  const [key, setKey] = useState(() => newIdempotencyKey());
  const amountCents = Math.round(Number(amount || (invoice ? invoice.balanceCents / 100 : 0)) * 100);
  const reset = () => { pay.reset(); setAmount(''); setKey(newIdempotencyKey()); };
  const referenceOk = REFERENCE_PATTERN.test(reference.trim());
  if (!invoice) return null;
  return (
    <Drawer open onClose={() => { reset(); onClose(); }} title={`Pay ${invoice.number}`}>
      {pay.isSuccess && pay.data.status === 'succeeded' && (
        <div data-state="payment-success" className="space-y-4">
          <Alert tone="success" title="Payment received">{fmtCents(pay.data.amountCents)} applied to {pay.data.invoice.number}. Invoice is now {pay.data.invoice.status.replace('_', ' ')}.</Alert>
          <Button onClick={() => { reset(); onClose(); }}>Done</Button>
        </div>
      )}
      {pay.isSuccess && pay.data.status === 'pending' && (
        <div data-state="payment-pending" className="space-y-4">
          <Alert tone="info" title="Payment is processing">Bank transfers take a moment to confirm. We will update your balance when the bank confirms.</Alert>
          <Button onClick={() => { reset(); onClose(); }}>Done</Button>
        </div>
      )}
      {pay.isSuccess && pay.data.status === 'failed' && (
        <div data-state="payment-failed" className="space-y-4">
          <Alert tone="danger" title="Payment failed">{pay.data.failureReason === 'card_declined' ? 'Your card was declined. Try another payment method.' : pay.data.failureReason ?? 'The payment could not be completed.'}</Alert>
          <Button onClick={reset}>Try again</Button>
        </div>
      )}
      {!pay.isSuccess && (
        <form className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!referenceOk) return;
          pay.mutate({ invoiceId: invoice.id, amountCents, method, paymentMethodRef: reference.trim(), idempotencyKey: key }, { onError: () => setKey(newIdempotencyKey()) });
        }}>
          <p className="text-sm text-muted">Balance due {fmtCents(invoice.balanceCents)} · due {fmtDate(invoice.dueDate)}</p>
          <Input label="Amount (USD)" type="number" step="0.01" min="0.01" max={(invoice.balanceCents / 100).toFixed(2)} value={amount || (invoice.balanceCents / 100).toFixed(2)} onChange={(e) => setAmount(e.target.value)} required hint="You can pay part of the balance." />
          <Select label="Payment method" value={method} onChange={(e) => { const m = e.target.value as 'card' | 'ach'; setMethod(m); if (Object.values(SANDBOX_REFERENCE).includes(reference)) setReference(SANDBOX_REFERENCE[m]); }}><option value="card">Card</option><option value="ach">Bank account (ACH)</option></Select>
          <Input label="Payment method reference" value={reference} onChange={(e) => setReference(e.target.value)} required autoComplete="off" spellCheck={false} pattern="(pm|ba|src|tok)_[A-Za-z0-9_]{4,120}" error={reference && !referenceOk ? 'Enter the token your payment provider issued (pm_…, ba_…).' : undefined} hint={method === 'card' ? 'Issued by the payment provider when you save a card with it. Sandbox token: pm_mock_card_4242.' : 'Issued by the payment provider when you link a bank account. Sandbox token: ba_mock_6789.'} />
          {pay.isError && <Alert tone="danger" title={pay.error instanceof ApiError ? pay.error.message : 'Payment could not be submitted'}>You can correct the amount or reference and submit again.</Alert>}
          <div className="flex gap-2"><Button type="submit" loading={pay.isPending} disabled={!referenceOk}>Pay {fmtCents(amountCents)}</Button><Button type="button" variant="secondary" onClick={() => { reset(); onClose(); }}>Cancel</Button></div>
          <p className="text-xs text-muted">Card and bank numbers are collected by the payment provider on its own secure page, never on this one. BOLAR only stores the reference it returns.</p>
        </form>
      )}
    </Drawer>
  );
}
