/**
 * Stripe's webhooks (Klang 0.0.29, docs/06, "Stripe directo"): `POST /webhooks/stripe`.
 *
 * - The signature is checked over the raw body (`verifyWebhook`), every event is stored raw in
 *   `processed_webhooks` with its `event.id` as the key (the idempotency), and it's answered at
 *   once and processed afterwards (routes/billing.ts).
 * - **A subscription is never applied as the event brings it.** Stripe doesn't guarantee the
 *   order of its events nor has a `modified_at`: each event of a subscription reads it again
 *   from Stripe (`syncStripeSubscription`) and applies that state, which is always the latest.
 *   An old or repeated event can't overwrite anything; at most it applies the same thing again.
 * - Every object is validated with Zod at the edge: the signature proves it's
 *   Stripe's, not that it has the shape we read.
 * - **Another stack's events are left alone** (Klang 0.0.30, docs/06, "Las pilas no se pisan"):
 *   what a stack creates in Stripe carries its origin (`klang_origin`), and an event about
 *   something of another origin is stored and marked as ignored, without refunding, cancelling or
 *   applying anything. Without an origin (before 0.0.30, or made by hand), as always.
 */
import { PRODUCTS, isServerProduct, type Interval, type Product } from '@klang/shared';
import type Stripe from 'stripe';
import { z } from 'zod';

import {
  processWebhook,
  recordWebhook,
  revokeRefundedSubscription,
  saveSubscription,
} from './billing.js';
import { logger } from './logger.js';
import { assignPass, releaseExpiredCheckout, revokePassOfPayment } from './overture.js';
import { stripeApi } from './stripe-api.js';
import { lookupKeyOfPriceId } from './stripe-catalog.js';
import { userOfStripeCustomer } from './stripe-customers.js';
import {
  billingAvailable,
  catalogOf,
  foreignOrigin,
  statusFromStripe,
  verifyWebhook,
  type CatalogEntry,
} from './stripe.js';

// --- What's read of each object ---

/** Stripe's metadata: strings. Anything else is dropped rather than failing the whole object. */
const metadataSchema = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((m) => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(m ?? {})) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  });

/** An id, or the expanded object that carries it. */
const idSchema = z.union([z.string(), z.object({ id: z.string() }).transform((o) => o.id)]);

const priceSchema = z.object({
  id: z.string(),
  lookup_key: z.string().nullish(),
  currency: z.string(),
  unit_amount: z.number().int().nullish(),
  currency_options: z
    .record(z.string(), z.object({ unit_amount: z.number().int().nullish() }))
    .nullish(),
});

const scheduleSchema = z.object({
  id: z.string(),
  current_phase: z.object({ start_date: z.number(), end_date: z.number() }).nullish(),
  phases: z.array(
    z.object({
      start_date: z.number(),
      items: z.array(z.object({ price: z.union([z.string(), priceSchema]) })),
    }),
  ),
});

const subscriptionSchema = z.object({
  id: z.string().min(1),
  status: z.string(),
  cancel_at_period_end: z.boolean(),
  currency: z.string(),
  customer: idSchema,
  metadata: metadataSchema,
  items: z.object({
    data: z.array(z.object({ current_period_end: z.number().int(), price: priceSchema })).min(1),
  }),
  /** Expanded with its phases when read again (`StripeApi.retrieveSubscription`). */
  schedule: z.union([z.string(), scheduleSchema]).nullish(),
});
type StripeSubscription = z.infer<typeof subscriptionSchema>;

const checkoutSessionSchema = z.object({
  id: z.string(),
  mode: z.string(),
  status: z.string().nullish(),
  payment_status: z.string(),
  customer: idSchema.nullish(),
  subscription: idSchema.nullish(),
  payment_intent: idSchema.nullish(),
  amount_total: z.number().int().nullish(),
  currency: z.string().nullish(),
  total_details: z.object({ amount_tax: z.number().int().nullish() }).nullish(),
  metadata: metadataSchema,
});

const invoiceSchema = z.object({
  id: z.string(),
  parent: z
    .object({
      subscription_details: z.object({ subscription: idSchema.nullish() }).nullish(),
    })
    .nullish(),
});

const chargeSchema = z.object({
  id: z.string(),
  refunded: z.boolean(),
  payment_intent: idSchema.nullish(),
});

const disputeSchema = z.object({
  id: z.string(),
  charge: idSchema,
  payment_intent: idSchema.nullish(),
});

const withIdSchema = z.object({ id: z.string().min(1) });

/**
 * Where an event's object says which stack made it (Klang 0.0.30): its own metadata (a
 * subscription, a Checkout session, the pass's invoice and its payment's charge) or, in a
 * subscription's invoice, the subscription's metadata that Stripe copies into it
 * (`parent.subscription_details.metadata`).
 */
const originCarrierSchema = z.object({
  metadata: metadataSchema,
  parent: z
    .object({ subscription_details: z.object({ metadata: metadataSchema }).nullish() })
    .nullish(),
});

/** The other stack an event's object belongs to, if it says so; null if it's ours or doesn't say. */
export function foreignOriginOf(object: unknown): string | null {
  const parsed = originCarrierSchema.safeParse(object);
  if (!parsed.success) return null;
  return (
    foreignOrigin(parsed.data.metadata) ??
    foreignOrigin(parsed.data.parent?.subscription_details?.metadata)
  );
}

/** What processing an event did: `ignored` says why it did nothing on purpose. */
export type StripeEventOutcome = { readonly ignored: string } | undefined;

function ignoredFrom(origin: string): StripeEventOutcome {
  return { ignored: `created by another stack (${origin})` };
}

// --- Subscriptions ---

const DIGITS = /^\d{1,20}$/;

function bigintOf(text: string | undefined): bigint | null {
  return text !== undefined && DIGITS.test(text) ? BigInt(text) : null;
}

type SubscriptionEntry = Extract<CatalogEntry, { kind: 'subscription' }>;

/** The lookup key of a schedule phase's price, expanded or only by id. */
async function lookupKeyOfPhasePrice(
  price: string | z.infer<typeof priceSchema>,
): Promise<string | null> {
  if (typeof price !== 'string') return price.lookup_key ?? null;
  // Without Stripe in this environment (the CI) there's no catalogue to ask.
  return billingAvailable ? lookupKeyOfPriceId(price) : null;
}

/**
 * The change scheduled for the renewal (docs/06, changing plans): the phase of the subscription's
 * schedule that comes after the current one, in our catalogue. Only one of the same family (a
 * plan isn't scheduled to become a tier) and different from what's paid now. Without it, the
 * three fields go to null and whatever was there is cleared.
 *
 * U3 creates the schedules (two phases: the current one until the end of the period, the new one
 * after); this only reads them.
 */
async function pendingOf(
  s: StripeSubscription,
  current: SubscriptionEntry,
  now: number,
): Promise<{
  pendingProduct: Product | null;
  pendingInterval: Interval | null;
  pendingAppliesAt: Date | null;
}> {
  const none = { pendingProduct: null, pendingInterval: null, pendingAppliesAt: null };
  if (!s.schedule || typeof s.schedule === 'string') return none;
  const after = s.schedule.current_phase?.end_date ?? Math.floor(now / 1000);
  const next = s.schedule.phases
    .filter((phase) => phase.start_date >= after)
    .sort((a, b) => a.start_date - b.start_date)[0];
  const price = next?.items[0]?.price;
  if (!next || price === undefined) return none;
  const target = catalogOf(await lookupKeyOfPhasePrice(price));
  if (target?.kind !== 'subscription') return none;
  if (isServerProduct(target.product) !== isServerProduct(current.product)) {
    logger.warn(
      { subscription: s.id, schedule: s.schedule.id },
      'stripe: scheduled change to a product that does not fit',
    );
    return none;
  }
  if (target.product === current.product && target.interval === current.interval) return none;
  return {
    pendingProduct: target.product,
    pendingInterval: target.interval,
    pendingAppliesAt: new Date(next.start_date * 1000),
  };
}

/** What the subscription charges per period, in its currency (the same number in each, S2). */
function amountOf(s: StripeSubscription, price: z.infer<typeof priceSchema>): number {
  const currency = s.currency.toLowerCase();
  if (price.currency.toLowerCase() === currency && price.unit_amount != null) {
    return price.unit_amount;
  }
  return price.currency_options?.[currency]?.unit_amount ?? price.unit_amount ?? 0;
}

/**
 * Creates or updates our copy of a Stripe subscription, as Stripe returned it when it was read
 * at `readAt` (the version: a copy read earlier doesn't overwrite one read later). For the
 * webhooks (`syncStripeSubscription`) and for U3, which applies what `subscriptions.update`
 * returns without waiting for the webhook.
 */
export async function applyStripeSubscription(raw: unknown, readAt: Date): Promise<void> {
  const s = subscriptionSchema.parse(raw);
  const item = s.items.data[0];
  if (!item) return;
  // Another stack's (0.0.30): its events are ignored before this, and its re-read too.
  const origin = foreignOrigin(s.metadata);
  if (origin !== null) {
    logger.info(
      { subscription: s.id, origin },
      'stripe: another stack’s subscription, not applied',
    );
    return;
  }
  const catalog = catalogOf(item.price.lookup_key);
  if (catalog?.kind !== 'subscription' || !PRODUCTS.includes(catalog.product)) {
    logger.warn(
      { subscription: s.id, price: item.price.id },
      'stripe: subscription to a price that is not ours',
    );
    return;
  }
  // `incomplete` (the first payment hasn't gone through) and statuses Stripe may add: nothing
  // is written until Stripe says more (`statusFromStripe`'s default).
  const status = statusFromStripe({
    status: s.status,
    cancel_at_period_end: s.cancel_at_period_end,
  });
  if (status === null) return;

  const userId = bigintOf(s.metadata['userId']) ?? (await userOfStripeCustomer(s.customer));
  if (userId === null) {
    logger.warn({ subscription: s.id }, 'stripe: subscription without a Klang user');
    return;
  }

  await saveSubscription({
    provider: 'stripe',
    id: s.id,
    customerId: s.customer,
    product: catalog.product,
    userId,
    guildId: bigintOf(s.metadata['guildId']),
    status,
    // Stripe doesn't say since when it's unpaid: the first time it's read so, kept after.
    pastDueSince: status === 'past_due' ? readAt : null,
    keepPastDueSince: true,
    currentPeriodEnd: new Date(item.current_period_end * 1000),
    cancelAtPeriodEnd: s.cancel_at_period_end,
    amount: amountOf(s, item.price),
    currency: s.currency.toLowerCase(),
    recurringInterval: catalog.interval,
    ...(await pendingOf(s, catalog, readAt.getTime())),
    version: readAt,
  });
}

/**
 * Reads a subscription again from Stripe and applies it: what every subscription event does,
 * whatever it brought. The version is the moment the read **started**: a read that started
 * earlier but finished later doesn't overwrite a newer one.
 */
export async function syncStripeSubscription(subscriptionId: string): Promise<void> {
  const readAt = new Date();
  const raw = await stripeApi().retrieveSubscription(subscriptionId);
  if (raw === null) {
    logger.warn({ subscription: subscriptionId }, 'stripe: the subscription is not in Stripe');
    return;
  }
  await applyStripeSubscription(raw, readAt);
}

// --- Refunds and disputes ---

/**
 * A payment refunded in full, or disputed: what it paid for is revoked at once and for good
 * (docs/06). The pass, if it was the pass; otherwise the subscription of its invoice, which is
 * also cancelled in Stripe (without refunding anything else) so it doesn't charge again for
 * something that no longer gives anything.
 */
async function revokeWhatWasPaid(paymentIntent: string, why: string): Promise<StripeEventOutcome> {
  // A pass is ours only if it's in our database: another stack's payment isn't.
  if (await revokePassOfPayment(paymentIntent)) return undefined;
  const subscription = await stripeApi().subscriptionOfPayment(paymentIntent);
  if (subscription === null) {
    logger.warn({ paymentIntent, why }, 'stripe: a payment of nothing of ours');
    return undefined;
  }
  // A charge doesn't carry the subscription's metadata; its invoice does (0.0.30).
  const origin = foreignOrigin(subscription.metadata);
  if (origin !== null) return ignoredFrom(origin);
  const subscriptionId = subscription.id;
  await revokeRefundedSubscription(subscriptionId);
  if (await stripeApi().cancelSubscription(subscriptionId)) {
    logger.warn({ subscription: subscriptionId, why }, 'stripe: subscription cancelled');
  }
  return undefined;
}

// --- The events ---

/** The part of an event that's read: its type and its object. */
export interface StripeEventLike {
  readonly id: string;
  readonly type: string;
  readonly data: { readonly object: unknown };
}

/**
 * What each event does. Those not here are stored and do nothing. An event about something
 * another stack made does nothing either, and says so (`ignored`).
 */
export async function processStripeEvent(event: StripeEventLike): Promise<StripeEventOutcome> {
  const object = event.data.object;
  const origin = foreignOriginOf(object);
  if (origin !== null) return ignoredFrom(origin);
  switch (event.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      await syncStripeSubscription(withIdSchema.parse(object).id);
      return;

    case 'invoice.paid':
    case 'invoice.payment_failed': {
      // A renewal paid, or failed (unpaid): the subscription says how it is now.
      const subscription = invoiceSchema.parse(object).parent?.subscription_details?.subscription;
      if (subscription) await syncStripeSubscription(subscription);
      return;
    }

    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = checkoutSessionSchema.parse(object);
      if (session.mode === 'subscription') {
        // The subscription arrives with its own events too; this one makes sure it's there.
        if (session.subscription) await syncStripeSubscription(session.subscription);
        return;
      }
      if (session.metadata['product'] !== 'overture') return;
      // Paid now (a card), or later (`async_payment_succeeded`): only then is there a number.
      if (session.payment_status !== 'paid' || !session.payment_intent || !session.customer) {
        return;
      }
      const tax = session.total_details?.amount_tax ?? 0;
      await assignPass({
        provider: 'stripe',
        id: session.payment_intent,
        customerId: session.customer,
        userId: session.metadata['userId'] ?? null,
        amount: (session.amount_total ?? 0) - tax,
        currency: (session.currency ?? 'usd').toLowerCase(),
      });
      return;
    }

    case 'checkout.session.expired':
      // A pass checkout that won't be paid: its slot goes back (overture.ts).
      await releaseExpiredCheckout(checkoutSessionSchema.parse(object));
      return;

    case 'charge.refunded': {
      const charge = chargeSchema.parse(object);
      // A partial refund (a prorated one, the staff's) doesn't revoke: only the whole.
      if (!charge.refunded || !charge.payment_intent) return;
      return revokeWhatWasPaid(charge.payment_intent, 'refunded');
    }

    case 'charge.dispute.created': {
      const dispute = disputeSchema.parse(object);
      if (!dispute.payment_intent) return;
      return revokeWhatWasPaid(dispute.payment_intent, 'disputed');
    }

    default:
      return;
  }
}

// --- Receiving them ---

/**
 * A webhook's body and signature, checked and stored. Returns the event if it has to be
 * processed now (it's new, or it failed before and comes again), null if it's a repeat. Throws
 * `Stripe.errors.StripeSignatureVerificationError` if the signature isn't Stripe's.
 */
export async function receiveStripeWebhook(
  rawBody: string,
  signature: string,
): Promise<Stripe.Event | null> {
  const event = verifyWebhook(rawBody, signature);
  return (await recordWebhook('stripe', event.id, event.type, event)) ? event : null;
}

/** Processes a received event and leaves it marked as processed or with its error. */
export function processStripeWebhook(event: StripeEventLike): Promise<void> {
  return processWebhook(event.id, event.type, () => processStripeEvent(event));
}
