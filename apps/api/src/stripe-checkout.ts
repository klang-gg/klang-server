/**
 * Stripe's Checkout inside Klang (Klang 0.0.29, S1; docs/06, "Stripe directo"): the API creates
 * the session and the web paints the payment with Stripe's Elements (`ui_mode: elements`): the
 * dialog, the summary and the pay button are Klang's, only the card fields are Stripe's. The card
 * goes from those fields to Stripe without passing through Klang, and what was bought arrives by
 * the webhook, never by the return.
 */
import { STRIPE_LOCALES, type CheckoutStarted, type Language } from '@klang/shared';

import { priceIdOf } from './stripe-catalog.js';
import { ensureStripeCustomer } from './stripe-customers.js';
import {
  ORIGIN_KEY,
  checkoutCurrency,
  stackOrigin,
  stripe,
  stripeCurrency,
  type LookupKey,
} from './stripe.js';

/** Where Stripe puts the session's id in the return URL. Not URL-encoded: Stripe looks for it. */
const SESSION_ID_TEMPLATE = '{CHECKOUT_SESSION_ID}';

/**
 * `url` plus `session_id={CHECKOUT_SESSION_ID}`, written by hand: `URLSearchParams` would encode
 * the braces and Stripe wouldn't replace them.
 */
export function returnUrlOf(url: URL): string {
  return `${url.toString()}${url.search ? '&' : '?'}session_id=${SESSION_ID_TEMPLATE}`;
}

export interface CheckoutInput {
  readonly userId: bigint;
  readonly email: string;
  readonly lookupKey: LookupKey;
  /** `subscription` for plans and tiers; `payment` (one-time) for the Overture Pass. */
  readonly mode: 'subscription' | 'payment';
  /** `userId`, `product` and, for a tier, `guildId`: on the session and on what it creates. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Where Stripe comes back to after a payment that needs leaving the page (a bank's app). */
  readonly returnUrl: URL;
  readonly language: Language;
  /** When the session stops accepting the payment (30 minutes at least, Stripe's minimum). */
  readonly expiresAt?: Date;
  /**
   * Where the buyer is (Cloudflare's `CF-IPCountry`, sale-currency.ts), to charge in the
   * currency the web showed them; without a customer currency nor a country, Stripe picks.
   */
  readonly country?: string | null;
}

/** The session's parameters: pure, so the tests check them without Stripe. */
export function checkoutParams(
  input: CheckoutInput & { readonly customerId: string; readonly priceId: string },
  customerCurrency: string | null,
) {
  const currency = checkoutCurrency({ customerCurrency, country: input.country ?? null });
  // Which stack made it (Klang 0.0.30, docs/06): on the session and on everything it creates, so
  // another stack listening to the same test account leaves it alone (stripe-webhooks.ts).
  const metadata = { ...input.metadata, [ORIGIN_KEY]: stackOrigin() };
  return {
    // Stripe's Elements in Klang's own dialog (the web styles them with the theme in use).
    ui_mode: 'elements',
    // The web confirms with `redirect: 'if_required'`: a card stays in Klang (3-D Secure in
    // Stripe's layer); only a payment method that leaves the page (a bank's) comes back here.
    return_url: returnUrlOf(input.returnUrl),
    mode: input.mode,
    customer: input.customerId,
    line_items: [{ price: input.priceId, quantity: 1 }],
    // A customer pays in one currency (its subscriptions and invoices); without one yet, the
    // country's, the one the web showed (sale-currency.ts); without a country either, Stripe
    // picks among the price's (euros or dollars) by where the buyer is (S2).
    ...(currency === null ? {} : { currency: stripeCurrency(currency) }),
    // Tax included in the price (`tax_behavior: inclusive`): Stripe Tax works out the part that's
    // tax with the buyer's address, kept on the customer. With `auto`, the Payment Element asks
    // for just what tax needs (country and postal code), inside the card fields.
    automatic_tax: { enabled: true },
    billing_address_collection: 'auto',
    customer_update: { address: 'auto' },
    locale: STRIPE_LOCALES[input.language],
    // Discount codes (Klang 0.0.30, docs/06): the team creates coupons and promotion codes in
    // Stripe's Dashboard, with their limits (which products, how many times, until when); the
    // web applies the one the person types with `applyPromotionCode`, and Stripe checks it.
    allow_promotion_codes: true,
    metadata,
    ...(input.mode === 'subscription'
      ? { subscription_data: { metadata } }
      : {
          payment_intent_data: { metadata },
          // An invoice for the one-time payment too: Stripe emails it and the portal lists it,
          // as the subscriptions' (docs/07, acceptance 7).
          invoice_creation: { enabled: true, invoice_data: { metadata } },
        }),
    ...(input.expiresAt === undefined
      ? {}
      : { expires_at: Math.floor(input.expiresAt.getTime() / 1000) }),
  } satisfies Parameters<ReturnType<typeof stripe>['checkout']['sessions']['create']>[0];
}

/**
 * A Checkout session for the person, with their customer (created the first time) and the
 * price of `lookupKey`. Returns what the web needs to show it.
 */
export async function createStripeCheckout(input: CheckoutInput): Promise<CheckoutStarted> {
  const [customer, priceId] = await Promise.all([
    ensureStripeCustomer(input.userId, input.email, input.language),
    priceIdOf(input.lookupKey),
  ]);
  const session = await stripe().checkout.sessions.create(
    checkoutParams({ ...input, customerId: customer.id, priceId }, customer.currency),
  );
  if (session.client_secret === null) {
    throw new Error('Stripe created a Checkout session for Elements without a client secret.');
  }
  return { clientSecret: session.client_secret, sessionId: session.id };
}
