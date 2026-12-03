/**
 * The pure bits of billing in the panel (Klang 0.0.29, docs/06): what can be done on a
 * subscription, a payment's tone and the amount the staff types to refund. Tested without React
 * (payments.test.ts).
 */
import type { AdminPayment, AdminSubscriptionRow } from '@klang/shared';

/** The payment statuses with a text, `billing:paymentStatus.<status>`. */
export const PAYMENT_STATUSES = [
  'paid',
  'refunded',
  'partially_refunded',
  'disputed',
  'pending',
  'failed',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** A status the API sent, if it's one with a text; another one is shown as it comes. */
export function knownPaymentStatus(status: string): PaymentStatus | null {
  return PAYMENT_STATUSES.find((s) => s === status) ?? null;
}

/** The colour of a payment's status tag. */
export function paymentTone(status: string): 'good' | 'warning' | 'bad' | 'neutral' {
  if (status === 'paid') return 'good';
  if (status === 'refunded' || status === 'partially_refunded') return 'warning';
  if (status === 'disputed' || status === 'failed') return 'bad';
  return 'neutral';
}

/**
 * Whether the staff can act on a subscription (cancel, revoke): a Stripe one still alive. What
 * was charged through Polar is history (0.0.29): it's shown, never acted on.
 */
export function canActOn(s: Pick<AdminSubscriptionRow, 'provider' | 'status' | 'refundedAt'>) {
  return s.provider === 'stripe' && s.status !== 'expired' && s.refundedAt === null;
}

/**
 * The cents of what the staff types: "4,99", "4.99", "4,99 €" or "US$ 4.99" (the symbol or code
 * is ignored). NaN if it isn't an amount.
 */
export function centsOf(text: string): number {
  const cleaned = text.replace(/[^\d,.-]/g, '');
  if (cleaned === '' || !/^-?\d*[.,]?\d{0,2}$/.test(cleaned)) return Number.NaN;
  return Math.round(Number(cleaned.replace(',', '.')) * 100);
}

/** Whether an amount (in cents) can be refunded from that payment. */
export function isRefundable(cents: number, payment: Pick<AdminPayment, 'refundable'>): boolean {
  return Number.isInteger(cents) && cents >= 1 && cents <= payment.refundable;
}
