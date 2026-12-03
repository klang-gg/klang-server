/**
 * Refunds through Stripe (Klang 0.0.29, docs/06, "Stripe directo"): the automatic ones of the
 * Overture Pass, the unused part of a subscription that ends early (a deleted server, the pass
 * bought while paying Plus or Pro) and the staff's (admin-billing.ts).
 *
 * Klang is the seller: a payment that paid an invoice is refunded with a **credit note** on that
 * invoice (`refund_amount`), never with a bare refund, so the invoice history the person sees and
 * Stripe Tax's reports subtract it, tax included. Only a payment without an invoice gets a plain
 * refund. Each one carries who did it (`klang`), why (`comment`) and Stripe's reason in its
 * metadata.
 *
 * Klang computes the prorated amounts itself, as it did with Polar: each paid invoice of the
 * period counts from when it was paid (the renewal's covers the whole period; a mid-period
 * upgrade's, from the upgrade). The calls go through `stripeApi()`, which the tests replace.
 */
import type { RefundReason } from '@klang/shared';
import { z } from 'zod';

import { logger } from './logger.js';
import { stripeApi, type StripeChargeInfo, type StripeInvoiceInfo } from './stripe-api.js';

/** Margin between the start of a period and the invoice charging it (Stripe makes them together). */
const PERIOD_MARGIN_MS = 60 * 60 * 1000;

/** What's read of the subscription: its status and the current period (in its item). */
const periodSchema = z.object({
  status: z.string(),
  items: z.object({
    data: z.array(z.object({ current_period_start: z.number(), current_period_end: z.number() })),
  }),
});

const ENDED = new Set(['canceled', 'incomplete_expired']);

/**
 * What a refund or credit note carries in its metadata: who did it (`klang`: `staff`,
 * `server-deleted`…), why, and Stripe's reason (a credit note can't say `requested_by_customer`).
 */
function refundMetadata(mark: string, comment: string, reason?: RefundReason) {
  return {
    klang: mark,
    comment: comment.slice(0, 500),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** How much of an invoice a credit note can still take back, tax included. */
export function creditableOf(invoice: StripeInvoiceInfo): number {
  if (invoice.status !== 'paid') return 0;
  return Math.max(0, Math.min(invoice.total, invoice.amountPaid) - invoice.credited);
}

/**
 * What can still be refunded of a charge: what's left of it, and no more than its invoice can
 * credit (if it paid one). Nothing of a failed or pending one, or of a disputed one (the bank
 * already took the money back, or will).
 */
export function refundableOf(charge: StripeChargeInfo, invoice: StripeInvoiceInfo | null): number {
  if (charge.status !== 'succeeded' || charge.disputed) return 0;
  const left = Math.max(0, charge.amount - charge.amountRefunded);
  return invoice?.status === 'paid' ? Math.min(left, creditableOf(invoice)) : left;
}

/** One refund of a payment: through its invoice if it has a paid one. */
export interface RefundRequest {
  readonly paymentIntent: string;
  /** The invoice it paid: a credit note on it if it's paid, a plain refund otherwise. */
  readonly invoice: StripeInvoiceInfo | null;
  /** In cents, tax included. */
  readonly amount: number;
  readonly reason?: RefundReason;
  readonly mark: string;
  readonly comment: string;
  /** The same request, retried, finds the same refund in Stripe instead of making another. */
  readonly idempotencyKey: string;
}

/** Refunds part (or all) of a payment. Says how: with a credit note or a plain refund. */
export async function refundPayment(request: RefundRequest): Promise<'credit_note' | 'refund'> {
  const metadata = refundMetadata(request.mark, request.comment, request.reason);
  if (request.invoice?.status === 'paid') {
    await stripeApi().createCreditNote({
      invoiceId: request.invoice.id,
      amount: request.amount,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      metadata,
      idempotencyKey: request.idempotencyKey,
    });
    return 'credit_note';
  }
  await stripeApi().refund({
    paymentIntent: request.paymentIntent,
    amount: request.amount,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    metadata,
    idempotencyKey: request.idempotencyKey,
  });
  return 'refund';
}

/**
 * Refunds the whole of a payment (what's left of it): the pass that was paid without being able
 * to give it (no slot, or a second one). The pass's payment has its invoice (`invoice_creation`),
 * so it's a credit note for what the invoice still has; without one, a plain refund of what's
 * left. The idempotency key makes a webhook's retry find the same refund instead of failing
 * because there's nothing left to refund.
 */
export async function refundPaymentInFull(
  paymentIntent: string,
  comment: string,
  mark: string,
  reason?: 'duplicate' | 'requested_by_customer',
): Promise<void> {
  const idempotencyKey = `klang:refund-in-full:${paymentIntent}`;
  const invoice = await stripeApi().invoiceOfPayment(paymentIntent);
  if (invoice?.status === 'paid') {
    const amount = creditableOf(invoice);
    if (amount < 1) return;
    await refundPayment({
      paymentIntent,
      invoice,
      amount,
      ...(reason === undefined ? {} : { reason }),
      mark,
      comment,
      idempotencyKey,
    });
    return;
  }
  await stripeApi().refund({
    paymentIntent,
    ...(reason === undefined ? {} : { reason }),
    metadata: refundMetadata(mark, comment, reason),
    idempotencyKey,
  });
}

/** The prorated part of one payment: what hasn't been used of the period since it was paid. */
export function unusedAmount(
  payment: {
    readonly amountPaid: number;
    readonly amountRefunded: number;
    readonly paidAt: number;
  },
  period: { readonly start: number; readonly end: number },
  now: number,
): number {
  const refundable = payment.amountPaid - payment.amountRefunded;
  if (refundable <= 0 || !(period.end > now)) return 0;
  // Paid before this period (an older renewal): it isn't this period's.
  if (payment.paidAt < period.start - PERIOD_MARGIN_MS) return 0;
  const from = Math.max(payment.paidAt, period.start);
  const unused = period.end > from ? Math.min(1, (period.end - now) / (period.end - from)) : 0;
  return Math.floor(refundable * unused);
}

/**
 * Ends a subscription **now** and refunds what hasn't been used of the current period, in
 * proportion (docs/06): when deleting a server it pays a tier for, or buying the Overture Pass
 * while paying Plus or Pro. Each paid invoice of the period gets a credit note for its unused
 * part. Throws if Stripe fails; a subscription Stripe doesn't have, or that has already ended,
 * has nothing to refund.
 *
 * The refunds go **before** the cancellation, and each invoice that already has a credit note
 * with this `mark` is skipped: if something fails halfway, trying again finishes the job without
 * refunding anything twice (cancelling first would leave a retry finding it ended, with nothing
 * refunded).
 */
export async function cancelAndRefundRemainder(
  subscriptionId: string,
  comment: string,
  mark: string,
  now = Date.now(),
): Promise<void> {
  const parsed = periodSchema.safeParse(await stripeApi().retrieveSubscription(subscriptionId));
  if (!parsed.success) return;
  const item = parsed.data.items.data[0];
  if (!item || ENDED.has(parsed.data.status)) return;
  const period = { start: item.current_period_start * 1000, end: item.current_period_end * 1000 };

  const payments = await stripeApi().paidPaymentsOf(
    subscriptionId,
    period.start - PERIOD_MARGIN_MS,
  );
  for (const payment of payments) {
    if (payment.marks?.includes(mark)) continue;
    const amount = unusedAmount(payment, period, now);
    if (amount < 1) continue;
    await stripeApi().createCreditNote({
      invoiceId: payment.invoiceId,
      amount,
      reason: 'requested_by_customer',
      metadata: refundMetadata(mark, comment, 'requested_by_customer'),
      // One per invoice and reason: two at once can't both refund it.
      idempotencyKey: `klang:${mark}:${payment.invoiceId}`,
    });
    logger.info(
      { subscription: subscriptionId, invoice: payment.invoiceId, amount },
      'stripe: unused part refunded with a credit note',
    );
  }
  await stripeApi().cancelSubscription(subscriptionId);
}
