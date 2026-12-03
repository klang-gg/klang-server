/**
 * The Stripe client, and what the rest of billing needs to talk to Stripe (Klang 0.0.29,
 * docs/06, "Stripe directo"): the catalogue's lookup keys, the currency of a Checkout, Stripe's
 * statuses in ours and the webhooks' signature. Everything but `stripe()` is pure, so it's
 * tested without the network (stripe.test.ts).
 *
 * Products and prices are found by their `lookup_key` (`plus_month` … `tier2_year`, `overture`),
 * not by ids pasted in the env, as Polar's were by their metadata: test mode and live mode have
 * their own without configuring anything. `pnpm --filter @klang/api products` creates them.
 */
import {
  INTERVALS,
  OVERTURE_PRICE,
  PRICES,
  PRODUCTS,
  STRIPE_API_VERSION,
  currencyForCountry,
  saleCurrencyOf,
  type Currency,
  type Interval,
  type Product,
  type SubscriptionStatus,
} from '@klang/shared';
import Stripe from 'stripe';

import { env } from './env.js';

/** With the `.env.example` placeholder (`dev`) the app works, but nothing can be bought. */
export const billingAvailable = env.STRIPE_SECRET_KEY !== 'dev';

/** How long a call to Stripe may take before it's given up: the routes wait for it. */
const TIMEOUT_MS = 15_000;

let client: Stripe | null = null;

/**
 * The one client, created on first use. With `STRIPE_SECRET_KEY=dev` it throws: whoever calls it
 * checks `billingAvailable` first and answers 503, as with Polar.
 */
export function stripe(): Stripe {
  if (!billingAvailable) throw new Error('Stripe is not configured here (STRIPE_SECRET_KEY=dev).');
  client ??= new Stripe(env.STRIPE_SECRET_KEY, {
    // Pinned: a change in the account's default version never changes what the SDK sends or
    // what the webhooks bring (the endpoint is created with the same one, docs/06).
    apiVersion: STRIPE_API_VERSION,
    timeout: TIMEOUT_MS,
    // Stripe adds an idempotency key to each retried POST, so a retry never charges twice.
    maxNetworkRetries: 2,
    appInfo: { name: 'Klang', url: 'https://klang.gg' },
  });
  return client;
}

// --- Webhooks ---

/** Stripe's own tolerance: a signature older than 5 minutes is a replay. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * The event of a webhook, once its signature has been checked over the **raw** body with the
 * endpoint's secret (`STRIPE_WEBHOOK_SECRET`). Throws `Stripe.errors.StripeSignatureVerificationError`
 * if it doesn't match or is too old. It doesn't need the secret key: with `dev` the tests'
 * webhooks, signed with `dev`, are verified the same way.
 */
export function verifyWebhook(
  rawBody: string | Buffer,
  signature: string,
  secret: string = env.STRIPE_WEBHOOK_SECRET,
  /** When it arrived, in milliseconds (the signature may be 5 minutes older at most). */
  receivedAt: number = Date.now(),
): Stripe.Event {
  return Stripe.webhooks.constructEvent(
    rawBody,
    signature,
    secret,
    WEBHOOK_TOLERANCE_SECONDS,
    undefined,
    receivedAt,
  );
}

// --- Whose stack it is ---

/**
 * The metadata key where everything a Klang stack creates in Stripe says which stack it was
 * (Klang 0.0.30, docs/06, "Las pilas no se pisan"): its `WEB_ORIGIN`. Several local stacks share
 * one Stripe test account, and each one's `stripe listen` receives every event of the account.
 */
export const ORIGIN_KEY = 'klang_origin';

/** This stack's origin, as it goes in the metadata. */
export function stackOrigin(): string {
  return env.WEB_ORIGIN;
}

/**
 * The origin that `metadata` says created it, if it's another stack's; null if it's this one's
 * or it doesn't say (created before 0.0.30, or by hand in the Dashboard): those are handled as
 * always. Production has one origin, so nothing there is ever another's.
 */
export function foreignOrigin(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  origin: string = stackOrigin(),
): string | null {
  const said = metadata?.[ORIGIN_KEY];
  return typeof said === 'string' && said !== '' && said !== origin ? said : null;
}

// --- The catalogue ---

/** The Overture Pass's one-time price. */
export const OVERTURE_LOOKUP_KEY = 'overture';

export type LookupKey = `${Product}_${Interval}` | typeof OVERTURE_LOOKUP_KEY;

/** The price of a plan or tier for a period: `plus_month`, `tier2_year`… */
export function lookupKeyOf(product: Product, interval: Interval): `${Product}_${Interval}` {
  return `${product}_${interval}`;
}

/** Every price Klang sells: the eight recurring ones and the pass. */
export const LOOKUP_KEYS: readonly LookupKey[] = [
  ...PRODUCTS.flatMap((product) => INTERVALS.map((interval) => lookupKeyOf(product, interval))),
  OVERTURE_LOOKUP_KEY,
];

export type CatalogEntry =
  | { readonly kind: 'subscription'; readonly product: Product; readonly interval: Interval }
  | { readonly kind: 'overture' };

/** What a Stripe price is in our catalogue, by its `lookup_key`; null if it isn't ours. */
export function catalogOf(lookupKey: string | null | undefined): CatalogEntry | null {
  if (lookupKey === OVERTURE_LOOKUP_KEY) return { kind: 'overture' };
  for (const product of PRODUCTS) {
    for (const interval of INTERVALS) {
      if (lookupKey === lookupKeyOf(product, interval)) {
        return { kind: 'subscription', product, interval };
      }
    }
  }
  return null;
}

/**
 * What a price costs, in cents, tax included (`tax_behavior: inclusive`): the same number in
 * every currency of `CURRENCIES` (S2, docs/06).
 */
export function unitAmountOf(entry: CatalogEntry): number {
  return entry.kind === 'overture' ? OVERTURE_PRICE : PRICES[entry.product][entry.interval];
}

// --- Currency ---

/** As Stripe writes it: lower case. */
export function stripeCurrency(currency: Currency): Lowercase<Currency> {
  return currency.toLowerCase() as Lowercase<Currency>;
}

/**
 * The currency to fix in a new Checkout (S2, docs/06, "Moneda"), or null to let Stripe choose
 * among the price's (by the buyer's location):
 * - the one the Stripe customer already pays in, if it's one of ours: a customer's subscriptions
 *   and invoices go in a single currency, and Stripe refuses a second one;
 * - otherwise, the country's (euros in Europe, dollars elsewhere), if it's known;
 * - otherwise, null.
 */
export function checkoutCurrency(input: {
  readonly customerCurrency?: string | null;
  readonly country?: string | null;
}): Currency | null {
  const current = saleCurrencyOf(input.customerCurrency);
  if (current) return current;
  if (input.country) return currencyForCountry(input.country);
  return null;
}

// --- Statuses ---

/** What decides the status of a Stripe subscription. */
export interface StripeSubscriptionState {
  readonly status: Stripe.Subscription.Status;
  readonly cancel_at_period_end: boolean;
}

/**
 * A Stripe subscription's status in ours (docs/06, "Stripe directo"):
 * - `active` and `trialing` → `active`, or `canceled` if it won't renew (`cancel_at_period_end`:
 *   benefits until the end of the period, as with Polar);
 * - `past_due` and `unpaid` → `past_due` (the 3-day grace counts from when it started);
 * - `canceled`, `incomplete_expired` and `paused` → `expired` (`paused` only happens to a trial
 *   without a card, which Klang doesn't have: no benefits while it lasts);
 * - `incomplete` (the first payment hasn't gone through) → null: it doesn't give the plan, and
 *   nothing is written until Stripe says more. A status Stripe adds later, null too.
 *
 * Only `cancel_at_period_end`: Klang cancels that way and the portal can't cancel (docs/06). A
 * `cancel_at` on another date would still renew until then.
 */
export function statusFromStripe(subscription: StripeSubscriptionState): SubscriptionStatus | null {
  switch (subscription.status) {
    case 'active':
    case 'trialing':
      return subscription.cancel_at_period_end ? 'canceled' : 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
    case 'paused':
      return 'expired';
    default:
      return null;
  }
}
