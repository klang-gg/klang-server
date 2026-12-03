/**
 * The calls to Stripe that billing makes after a payment (Klang 0.0.29, docs/06): reading a
 * subscription again, finding the subscription of a payment, refunding (with a credit note when
 * there's an invoice) and cancelling, and what the staff panel reads (charges and invoices).
 * They're together behind one interface so the tests can put a fake in their place
 * (`replaceStripeApiForTests`) and exercise the webhooks, the refunds and the panel without the
 * network.
 *
 * What a webhook brings is never applied as it is: each subscription event reads the
 * subscription again (`retrieveSubscription`), which is always the latest state, whatever order
 * the events arrive in.
 */
import Stripe from 'stripe';

import { logger } from './logger.js';
import { lookupKeyOfPriceId } from './stripe-catalog.js';
import {
  couponTermsOf,
  couponsMissingCurrency,
  discountIdOf,
  paymentDiscountOf,
  subscriptionDiscountsOf,
  type CouponTerms,
  type PaymentDiscount,
  type SubscriptionDiscounts,
} from './stripe-discounts.js';
import { catalogOf, stripe, unitAmountOf } from './stripe.js';

/** A paid invoice payment of a subscription: what a prorated refund is computed from. */
export interface PaidPayment {
  readonly invoiceId: string;
  /** `pi_…`: what's refunded. */
  readonly paymentIntent: string;
  /** In cents of `currency`, tax included. */
  readonly amountPaid: number;
  /** What has already been refunded of it, in cents. */
  readonly amountRefunded: number;
  readonly currency: string;
  /** When it was paid, in milliseconds. */
  readonly paidAt: number;
  /**
   * The `klang` marks of the credit notes and refunds already made on it (`server-deleted`,
   * `overture-proration`…): a retry doesn't refund the same thing twice.
   */
  readonly marks?: readonly string[];
}

/** A refund of a charge, as the panel shows it. */
export interface StripeRefundInfo {
  readonly id: string;
  readonly amount: number;
  readonly currency: string;
  /** Stripe's reason, or the one Klang left in its metadata (a credit note's refund has none). */
  readonly reason: string | null;
  readonly status: string;
  /** In milliseconds. */
  readonly createdAt: number;
}

/** A charge: one payment (or a failed attempt) of a customer. */
export interface StripeChargeInfo {
  /** `ch_…` (`py_…` for some payment methods). */
  readonly id: string;
  readonly paymentIntent: string | null;
  readonly customer: string | null;
  /** In cents of `currency`, tax included. */
  readonly amount: number;
  readonly amountRefunded: number;
  readonly currency: string;
  /** `succeeded`, `pending` or `failed`. */
  readonly status: string;
  readonly disputed: boolean;
  readonly description: string | null;
  /** In milliseconds. */
  readonly createdAt: number;
  readonly refunds: readonly StripeRefundInfo[];
}

/** An invoice: what Stripe sends and the portal shows, and what a credit note corrects. */
export interface StripeInvoiceInfo {
  readonly id: string;
  readonly number: string | null;
  /** Its page in Stripe (`hosted_invoice_url`). */
  readonly url: string | null;
  /** `draft`, `open`, `paid`, `uncollectible` or `void`. */
  readonly status: string;
  /** Tax included, in cents of `currency`. */
  readonly total: number;
  /** Its taxes (0 where Klang isn't registered: docs/06, S4). */
  readonly tax: number;
  readonly amountPaid: number;
  /** What credit notes have already taken off it after it was paid. */
  readonly credited: number;
  readonly currency: string;
  readonly customer: string | null;
  readonly subscription: string | null;
  /** Its first line ("1 × Klang Plus (at €4.99 / month)"). */
  readonly description: string | null;
  /** In milliseconds. */
  readonly createdAt: number;
  /** The payments (`pi_…`) that paid it, when they're expanded (the lists); empty otherwise. */
  readonly paymentIntents: readonly string[];
  /**
   * What a discount code took off it (0.0.30): the amount, tax included, and the codes typed
   * (empty if the team applied a coupon without a code); null without a discount. Since 0.0.31,
   * also what it took off inside the prorated lines of a change of plan (`prorated`).
   */
  readonly discount: PaymentDiscount | null;
}

/** A page of a Stripe list. */
export interface StripePage<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
}

export interface StripeApi {
  /**
   * A subscription as Stripe has it right now, with its schedule's phases and their prices
   * (`expand`), or null if Stripe doesn't have it. Returned as `unknown`: whoever reads it
   * validates it (stripe-webhooks.ts), and the tests' fake returns minimal objects.
   */
  retrieveSubscription(id: string): Promise<unknown>;
  /**
   * The subscription an invoice's payment belongs to (a charge doesn't say), or null, with the
   * subscription's metadata as its invoice copied it (its origin, 0.0.30: no extra call).
   */
  subscriptionOfPayment(paymentIntent: string): Promise<{
    readonly id: string;
    readonly metadata: Readonly<Record<string, string>>;
  } | null>;
  /** The paid payments of a subscription's invoices since `since` (ms), newest first. */
  paidPaymentsOf(subscriptionId: string, since: number): Promise<PaidPayment[]>;
  /** A refund of a payment: the whole of what's left if `amount` is missing. */
  refund(input: {
    readonly paymentIntent: string;
    readonly amount?: number;
    readonly reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
    readonly metadata: Record<string, string>;
    readonly idempotencyKey?: string;
  }): Promise<void>;
  /**
   * Ends a subscription now, without Stripe's own proration (Klang refunds what it decides).
   * `false` if there was nothing to cancel: it doesn't exist or has already ended.
   */
  cancelSubscription(id: string): Promise<boolean>;
  /** Deletes a customer (its invoices stay in Stripe). Nothing if it doesn't exist. */
  deleteCustomer(id: string): Promise<void>;

  // --- Credit notes and the staff panel (U4) ---

  /** The invoice a payment paid, or null if it paid none. */
  invoiceOfPayment(paymentIntent: string): Promise<StripeInvoiceInfo | null>;
  /**
   * A credit note on a paid invoice that refunds `amount` (tax included) of its payment: how a
   * paid invoice is refunded so that its history and Stripe Tax subtract it. A credit note only
   * has `duplicate` and `fraudulent` of Stripe's refund reasons; the rest go without one.
   */
  createCreditNote(input: {
    readonly invoiceId: string;
    readonly amount: number;
    readonly reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
    readonly metadata: Record<string, string>;
    readonly idempotencyKey: string;
  }): Promise<void>;
  /** A charge with its refunds, or null if Stripe doesn't have it. */
  retrieveCharge(id: string): Promise<StripeChargeInfo | null>;
  /** A customer's charges, newest first, with their refunds. */
  listCharges(
    customer: string,
    page: {
      readonly limit: number;
      readonly after?: string | undefined;
      /** Only those created since then (ms). */
      readonly since?: number | undefined;
    },
  ): Promise<StripePage<StripeChargeInfo>>;
  /** A customer's or a subscription's invoices, newest first, with their payments. */
  listInvoices(
    of: { readonly customer: string } | { readonly subscription: string },
    page: {
      readonly limit: number;
      readonly after?: string | undefined;
      /** Created between these two moments (ms), both included. */
      readonly from?: number | undefined;
      readonly to?: number | undefined;
    },
  ): Promise<StripePage<StripeInvoiceInfo>>;

  // --- The MRR without the discounts (0.0.31) ---

  /**
   * The discounts of the subscriptions that are charged (active, or unpaid in their grace), by
   * Stripe's id (`sub_…`): only those with some. The staff panel's MRR subtracts them.
   */
  subscriptionDiscounts(): Promise<Map<string, SubscriptionDiscounts>>;
}

/** Stripe saying "there's no such thing" (a test object deleted, another account's id). */
export function isMissing(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError &&
    (error.code === 'resource_missing' || error.statusCode === 404)
  );
}

function idOf(value: string | { readonly id: string } | null | undefined): string | null {
  if (value == null) return null;
  return typeof value === 'string' ? value : value.id;
}

/** Statuses after which a subscription can't be cancelled any more. */
const ENDED = new Set<string>(['canceled', 'incomplete_expired']);

const toMs = (seconds: number): number => seconds * 1000;
const toSeconds = (ms: number): number => Math.floor(ms / 1000);

/** The codes behind an invoice's discounts, when they're expanded with their promotion code. */
function codesOf(invoice: Stripe.Invoice): string[] {
  return invoice.discounts.flatMap((discount) => {
    if (typeof discount === 'string' || discount.deleted) return [];
    const promotion = discount.promotion_code;
    return promotion !== null && typeof promotion !== 'string' ? [promotion.code] : [];
  });
}

/** The invoice's discounts with their coupon, by id, when `discounts.source.coupon` is expanded. */
function couponsOf(invoice: Stripe.Invoice): Map<string, CouponTerms> {
  const coupons = new Map<string, CouponTerms>();
  for (const discount of invoice.discounts) {
    if (typeof discount === 'string' || discount.deleted) continue;
    const coupon = couponTermsOf(discount.source.coupon);
    if (coupon !== null) coupons.set(discount.id, coupon);
  }
  return coupons;
}

function priceOfLine(line: Stripe.InvoiceLineItem): string | null {
  return idOf(line.pricing?.price_details?.price);
}

function isProration(line: Stripe.InvoiceLineItem): boolean {
  return (
    line.parent?.subscription_item_details?.proration ??
    line.parent?.invoice_item_details?.proration ??
    false
  );
}

/**
 * The list prices that the prorated discounts of an amount off need, by price id, from the
 * catalogue (cached: no call to Stripe when no line needs it, nor most times when one does).
 */
async function unitAmountsFor(invoices: readonly Stripe.Invoice[]): Promise<Map<string, number>> {
  const needed = new Set<string>();
  for (const invoice of invoices) {
    const coupons = couponsOf(invoice);
    for (const line of invoice.lines.data) {
      const price = priceOfLine(line);
      if (price === null || !isProration(line)) continue;
      const byAmount = (line.discount_amounts ?? []).some(
        (d) => coupons.get(discountIdOf(d.discount))?.amountOff != null,
      );
      if (byAmount) needed.add(price);
    }
  }
  const amounts = new Map<string, number>();
  for (const price of needed) {
    const entry = catalogOf(await lookupKeyOfPriceId(price));
    if (entry !== null) amounts.set(price, unitAmountOf(entry));
  }
  return amounts;
}

function invoiceInfo(
  invoice: Stripe.Invoice,
  unitAmounts: ReadonlyMap<string, number> = new Map(),
): StripeInvoiceInfo {
  const discount = paymentDiscountOf({
    currency: invoice.currency,
    totals: (invoice.total_discount_amounts ?? []).map((d) => ({
      discount: discountIdOf(d.discount),
      amount: d.amount,
    })),
    lines: invoice.lines.data.map((line) => {
      const price = priceOfLine(line);
      return {
        amount: line.amount,
        proration: isProration(line),
        discountAmounts: (line.discount_amounts ?? []).map((d) => ({
          discount: discountIdOf(d.discount),
          amount: d.amount,
        })),
        unitAmount: price === null ? null : (unitAmounts.get(price) ?? null),
      };
    }),
    coupons: couponsOf(invoice),
    codes: codesOf(invoice),
  });
  return {
    id: invoice.id,
    number: invoice.number,
    url: invoice.hosted_invoice_url ?? null,
    status: invoice.status ?? 'draft',
    total: invoice.total,
    tax: (invoice.total_taxes ?? []).reduce((sum, tax) => sum + tax.amount, 0),
    amountPaid: invoice.amount_paid,
    credited: invoice.post_payment_credit_notes_amount,
    currency: invoice.currency,
    customer: idOf(invoice.customer),
    subscription: idOf(invoice.parent?.subscription_details?.subscription),
    description: invoice.lines.data[0]?.description ?? invoice.description,
    createdAt: toMs(invoice.created),
    paymentIntents: (invoice.payments?.data ?? []).flatMap((payment) => {
      const paymentIntent = idOf(payment.payment.payment_intent);
      return paymentIntent === null ? [] : [paymentIntent];
    }),
    discount,
  };
}

function chargeInfo(charge: Stripe.Charge): StripeChargeInfo {
  return {
    id: charge.id,
    paymentIntent: idOf(charge.payment_intent),
    customer: idOf(charge.customer),
    amount: charge.amount,
    amountRefunded: charge.amount_refunded,
    currency: charge.currency,
    status: charge.status,
    disputed: charge.disputed,
    description: charge.description,
    createdAt: toMs(charge.created),
    refunds: (charge.refunds?.data ?? []).map((refund) => ({
      id: refund.id,
      amount: refund.amount,
      currency: refund.currency,
      reason: refund.reason ?? refund.metadata?.['reason'] ?? null,
      status: refund.status ?? 'pending',
      createdAt: toMs(refund.created),
    })),
  };
}

/** The `klang` mark of something Klang created in Stripe, from its metadata. */
function markOf(metadata: Stripe.Metadata | null | undefined): string[] {
  const mark = metadata?.['klang'];
  return mark ? [mark] : [];
}

const live: StripeApi = {
  async retrieveSubscription(id) {
    try {
      // The schedule with its phases' prices: the change scheduled for the renewal (U3).
      return await stripe().subscriptions.retrieve(id, {
        expand: ['schedule.phases.items.price'],
      });
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  },

  async subscriptionOfPayment(paymentIntent) {
    const page = await stripe().invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntent },
      limit: 1,
      expand: ['data.invoice'],
    });
    const invoice = page.data[0]?.invoice;
    if (!invoice || typeof invoice === 'string' || invoice.deleted) return null;
    const details = invoice.parent?.subscription_details;
    const id = idOf(details?.subscription);
    return id === null ? null : { id, metadata: details?.metadata ?? {} };
  },

  async paidPaymentsOf(subscriptionId, since) {
    const invoices = await stripe().invoices.list({
      subscription: subscriptionId,
      status: 'paid',
      created: { gte: Math.floor(since / 1000) },
      limit: 10,
      expand: ['data.payments'],
    });
    const paid: PaidPayment[] = [];
    for (const invoice of invoices.data) {
      for (const payment of invoice.payments?.data ?? []) {
        const paymentIntent = idOf(payment.payment.payment_intent);
        const paidAt = payment.status_transitions.paid_at;
        if (payment.status !== 'paid' || paymentIntent === null || paidAt === null) continue;
        const [refunds, creditNotes] = await Promise.all([
          stripe().refunds.list({ payment_intent: paymentIntent, limit: 100 }),
          stripe().creditNotes.list({ invoice: invoice.id, limit: 100 }),
        ]);
        const amountRefunded = refunds.data
          .filter((r) => r.status !== 'failed' && r.status !== 'canceled')
          .reduce((sum, r) => sum + r.amount, 0);
        paid.push({
          marks: [
            ...refunds.data.flatMap((r) => markOf(r.metadata)),
            ...creditNotes.data
              .filter((note) => note.status !== 'void')
              .flatMap((note) => markOf(note.metadata)),
          ],
          invoiceId: invoice.id,
          paymentIntent,
          amountPaid: payment.amount_paid ?? 0,
          amountRefunded,
          currency: payment.currency,
          paidAt: paidAt * 1000,
        });
      }
    }
    return paid.sort((a, b) => b.paidAt - a.paidAt);
  },

  async refund({ paymentIntent, amount, reason, metadata, idempotencyKey }) {
    await stripe().refunds.create(
      {
        payment_intent: paymentIntent,
        ...(amount === undefined ? {} : { amount }),
        ...(reason === undefined ? {} : { reason }),
        metadata,
      },
      idempotencyKey === undefined ? undefined : { idempotencyKey },
    );
  },

  async cancelSubscription(id) {
    try {
      const current = await stripe().subscriptions.retrieve(id);
      if (ENDED.has(current.status)) return false;
      await stripe().subscriptions.cancel(id, { prorate: false, invoice_now: false });
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  },

  async deleteCustomer(id) {
    try {
      await stripe().customers.del(id);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  },

  async invoiceOfPayment(paymentIntent) {
    const page = await stripe().invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntent },
      limit: 1,
      // With its discounts' codes (0.0.30): the panel shows them. Four levels, Stripe's most.
      expand: ['data.invoice.discounts.promotion_code'],
    });
    const invoice = page.data[0]?.invoice;
    if (!invoice || typeof invoice === 'string' || invoice.deleted) return null;
    return invoiceInfo(invoice);
  },

  async createCreditNote({ invoiceId, amount, reason, metadata, idempotencyKey }) {
    const note = await stripe().creditNotes.create(
      {
        invoice: invoiceId,
        amount,
        refund_amount: amount,
        ...(reason === 'duplicate' || reason === 'fraudulent' ? { reason } : {}),
        metadata,
        expand: ['refunds.refund'],
      },
      { idempotencyKey },
    );
    // The refund it creates doesn't take the credit note's metadata: it's copied, so Stripe's
    // dashboard says who refunded it and why there too. Only a label: if it fails, the credit
    // note, which has it, is enough.
    for (const { refund } of note.refunds) {
      const id = idOf(refund);
      if (id === null) continue;
      try {
        await stripe().refunds.update(id, { metadata });
      } catch (error) {
        logger.warn({ err: error, refund: id }, 'stripe: could not label a credit note’s refund');
      }
    }
  },

  async retrieveCharge(id) {
    try {
      return chargeInfo(await stripe().charges.retrieve(id, { expand: ['refunds'] }));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  },

  async listCharges(customer, { limit, after, since }) {
    const page = await stripe().charges.list({
      customer,
      limit,
      ...(after === undefined ? {} : { starting_after: after }),
      ...(since === undefined ? {} : { created: { gte: toSeconds(since) } }),
      expand: ['data.refunds'],
    });
    return { items: page.data.map(chargeInfo), hasMore: page.has_more };
  },

  async listInvoices(of, { limit, after, from, to }) {
    const created = {
      ...(from === undefined ? {} : { gte: toSeconds(from) }),
      ...(to === undefined ? {} : { lte: Math.ceil(to / 1000) }),
    };
    const page = await stripe().invoices.list({
      ...of,
      limit,
      ...(after === undefined ? {} : { starting_after: after }),
      ...(Object.keys(created).length === 0 ? {} : { created }),
      // The discounts' coupons (0.0.31): what a code took off inside the prorated lines.
      expand: ['data.payments', 'data.discounts.promotion_code', 'data.discounts.source.coupon'],
    });
    const unitAmounts = await unitAmountsFor(page.data);
    return {
      items: page.data.map((invoice) => invoiceInfo(invoice, unitAmounts)),
      hasMore: page.has_more,
    };
  },

  async subscriptionDiscounts() {
    const found = new Map<string, SubscriptionDiscounts>();
    const missing = new Map<string, Stripe.Subscription[]>();
    // Klang's statuses that are charged: `active` (and `trialing`, which Klang doesn't use) and
    // `past_due`/`unpaid` (in their grace). Stripe filters by one status per list.
    for (const status of ['active', 'past_due', 'unpaid'] as const) {
      for await (const subscription of stripe().subscriptions.list({
        status,
        limit: 100,
        expand: ['data.discounts.source.coupon'],
      })) {
        const discounts = subscriptionDiscountsOf(subscription);
        if (discounts === null) continue;
        found.set(subscription.id, discounts);
        for (const coupon of couponsMissingCurrency(subscription)) {
          missing.set(coupon, [...(missing.get(coupon) ?? []), subscription]);
        }
      }
    }
    // An amount off in another currency: its `currency_options`, read apart (rare). A coupon
    // deleted after it was applied still discounts, but can't be read any more (seen in test
    // mode): without its options, that subscription counts at the amount it can tell.
    for (const [id, subscriptions] of missing) {
      let coupon: Stripe.Coupon;
      try {
        coupon = await stripe().coupons.retrieve(id, { expand: ['currency_options'] });
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const subscription of subscriptions) {
        const withOptions = subscriptionDiscountsOf({
          ...subscription,
          discounts: subscription.discounts.map((discount) =>
            typeof discount !== 'string' &&
            typeof discount.source.coupon !== 'string' &&
            discount.source.coupon?.id === id
              ? { ...discount, source: { ...discount.source, coupon } }
              : discount,
          ),
        });
        if (withOptions !== null) found.set(subscription.id, withOptions);
      }
    }
    return found;
  },
};

let current: StripeApi = live;

/** The calls in use: Stripe's, or the tests' fake. */
export function stripeApi(): StripeApi {
  return current;
}

/**
 * For the tests that run billing in their own process (stripe-webhooks.test.ts): what isn't
 * given fails loudly, so a test never reaches the network by accident. Returns how to undo it.
 */
export function replaceStripeApiForTests(fake: Partial<StripeApi>): () => void {
  const missing = (name: string) => () => {
    throw new Error(`The fake Stripe doesn't have ${name}.`);
  };
  current = {
    retrieveSubscription: fake.retrieveSubscription ?? missing('retrieveSubscription'),
    subscriptionOfPayment: fake.subscriptionOfPayment ?? missing('subscriptionOfPayment'),
    paidPaymentsOf: fake.paidPaymentsOf ?? missing('paidPaymentsOf'),
    refund: fake.refund ?? missing('refund'),
    cancelSubscription: fake.cancelSubscription ?? missing('cancelSubscription'),
    deleteCustomer: fake.deleteCustomer ?? missing('deleteCustomer'),
    invoiceOfPayment: fake.invoiceOfPayment ?? missing('invoiceOfPayment'),
    createCreditNote: fake.createCreditNote ?? missing('createCreditNote'),
    retrieveCharge: fake.retrieveCharge ?? missing('retrieveCharge'),
    listCharges: fake.listCharges ?? missing('listCharges'),
    listInvoices: fake.listInvoices ?? missing('listInvoices'),
    subscriptionDiscounts: fake.subscriptionDiscounts ?? missing('subscriptionDiscounts'),
  };
  return () => {
    current = live;
  };
}
