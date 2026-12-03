import { OVERTURE_PRICE, PRICES, STRIPE_API_VERSION } from '@klang/shared';
import {
  stripeCheckoutSession,
  stripeEvent,
  stripeInvoice,
  stripePrice,
  stripeSignature,
  stripeSubscription,
  stripeTime,
} from '@klang/shared/stripe-testing';
import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';

import {
  LOOKUP_KEYS,
  ORIGIN_KEY,
  catalogOf,
  checkoutCurrency,
  foreignOrigin,
  lookupKeyOf,
  statusFromStripe,
  stripeCurrency,
  unitAmountOf,
  verifyWebhook,
} from './stripe.js';

/**
 * The Stripe module without the network (Klang 0.0.29, docs/06): the catalogue's lookup keys,
 * the currency, the statuses, and that the tests' signing helper signs what the official SDK
 * verifies.
 */
describe('the catalogue by lookup key', () => {
  it('has the eight recurring prices and the pass, by name', () => {
    expect(LOOKUP_KEYS).toEqual([
      'plus_month',
      'plus_year',
      'pro_month',
      'pro_year',
      'tier1_month',
      'tier1_year',
      'tier2_month',
      'tier2_year',
      'overture',
    ]);
    expect(lookupKeyOf('tier2', 'year')).toBe('tier2_year');
  });

  it('reads each key back as what it is, and nothing else as ours', () => {
    expect(catalogOf('plus_month')).toEqual({
      kind: 'subscription',
      product: 'plus',
      interval: 'month',
    });
    expect(catalogOf('tier1_year')).toEqual({
      kind: 'subscription',
      product: 'tier1',
      interval: 'year',
    });
    expect(catalogOf('overture')).toEqual({ kind: 'overture' });
    for (const key of LOOKUP_KEYS) expect(catalogOf(key), key).not.toBeNull();
    // Polar's metadata names, another app's price, a price without a key.
    for (const key of [
      'plus',
      'plus_week',
      'klang_plus_month',
      'PLUS_MONTH',
      '',
      null,
      undefined,
    ]) {
      expect(catalogOf(key), String(key)).toBeNull();
    }
  });

  it('costs what the shared catalogue says, the same number in euros and dollars', () => {
    expect(unitAmountOf({ kind: 'subscription', product: 'plus', interval: 'month' })).toBe(499);
    expect(unitAmountOf({ kind: 'subscription', product: 'tier2', interval: 'year' })).toBe(
      PRICES.tier2.year,
    );
    expect(unitAmountOf({ kind: 'overture' })).toBe(OVERTURE_PRICE);
    expect(stripeCurrency('EUR')).toBe('eur');
    expect(stripeCurrency('USD')).toBe('usd');
  });
});

describe('the currency of a Checkout (S2)', () => {
  it('keeps the one the customer already pays in: Stripe refuses a second one', () => {
    expect(checkoutCurrency({ customerCurrency: 'eur', country: 'US' })).toBe('EUR');
    expect(checkoutCurrency({ customerCurrency: 'usd', country: 'ES' })).toBe('USD');
  });

  it('otherwise the country’s, and with nothing known Stripe chooses', () => {
    expect(checkoutCurrency({ customerCurrency: null, country: 'ES' })).toBe('EUR');
    expect(checkoutCurrency({ country: 'US' })).toBe('USD');
    // A customer in a currency we don't sell in (none should exist) doesn't fix anything.
    expect(checkoutCurrency({ customerCurrency: 'gbp', country: 'FR' })).toBe('EUR');
    expect(checkoutCurrency({})).toBeNull();
  });
});

describe('Stripe’s statuses in ours (docs/06)', () => {
  const cases: [Stripe.Subscription.Status, boolean, string | null][] = [
    ['active', false, 'active'],
    ['active', true, 'canceled'],
    ['trialing', false, 'active'],
    ['trialing', true, 'canceled'],
    ['past_due', false, 'past_due'],
    // Canceling an unpaid one doesn't hide that it's unpaid.
    ['past_due', true, 'past_due'],
    ['unpaid', false, 'past_due'],
    ['canceled', false, 'expired'],
    ['incomplete_expired', false, 'expired'],
    ['paused', false, 'expired'],
    // The first payment hasn't gone through: no plan, nothing written.
    ['incomplete', false, null],
    // One Stripe adds one day.
    ['something_new', false, null],
  ];
  it.each(cases)('%s (cancel_at_period_end %s) → %s', (status, cancelAtPeriodEnd, expected) => {
    expect(statusFromStripe({ status, cancel_at_period_end: cancelAtPeriodEnd })).toBe(expected);
  });
});

describe('the tests’ webhook signing helper, against the official SDK', () => {
  const secret = 'whsec_klangTestSecret0001';
  const subscription = stripeSubscription({
    customer: 'cus_Test0001',
    price: stripePrice({ lookupKey: 'plus_month', unitAmount: 499, currency: 'eur' }),
    metadata: { userId: '123' },
  });
  const event = stripeEvent('customer.subscription.updated', subscription);
  const body = JSON.stringify(event);

  it('signs what Stripe’s SDK accepts, as the API verifies it', () => {
    const verified = verifyWebhook(body, stripeSignature(body, secret), secret);
    expect(verified.id).toBe(event.id);
    expect(verified.type).toBe('customer.subscription.updated');
    expect(verified.api_version).toBe(STRIPE_API_VERSION);
    // The same header the SDK makes for its own tests.
    const timestamp = stripeTime();
    expect(stripeSignature(body, secret, timestamp)).toBe(
      Stripe.webhooks.generateTestHeaderString({ payload: body, secret, timestamp }),
    );
  });

  it('a wrong secret, a changed body or an old signature are refused', () => {
    expect(() => verifyWebhook(body, stripeSignature(body, 'whsec_other'), secret)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    expect(() =>
      verifyWebhook(body.replace('"123"', '"124"'), stripeSignature(body, secret), secret),
    ).toThrow(Stripe.errors.StripeSignatureVerificationError);
    const old = stripeTime() - 301;
    expect(() => verifyWebhook(body, stripeSignature(body, secret, old), secret)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    // Within the 5 minutes, it goes in.
    expect(verifyWebhook(body, stripeSignature(body, secret, stripeTime() - 290), secret).id).toBe(
      event.id,
    );
  });

  it('builds events in the shape the history index reads (docs/02)', () => {
    const session = stripeCheckoutSession({ customer: 'cus_1', mode: 'subscription' });
    expect(typeof session['subscription']).toBe('string');
    expect(
      stripeCheckoutSession({ customer: 'cus_1', mode: 'payment' })['subscription'],
    ).toBeNull();
    const invoice = stripeInvoice({ customer: 'cus_1', subscription: 'sub_1' });
    expect(invoice['parent']).toMatchObject({ subscription_details: { subscription: 'sub_1' } });
  });
});

describe('whose stack made it (0.0.30)', () => {
  const here = 'http://localhost:5721';

  it('another origin is another stack’s', () => {
    expect(foreignOrigin({ [ORIGIN_KEY]: 'http://localhost:5173' }, here)).toBe(
      'http://localhost:5173',
    );
  });

  it('this one, none, an empty one or something that isn’t text: handled as always', () => {
    expect(foreignOrigin({ [ORIGIN_KEY]: here }, here)).toBeNull();
    expect(foreignOrigin({ userId: '1' }, here)).toBeNull();
    expect(foreignOrigin({ [ORIGIN_KEY]: '' }, here)).toBeNull();
    expect(foreignOrigin({ [ORIGIN_KEY]: 5 }, here)).toBeNull();
    expect(foreignOrigin(null, here)).toBeNull();
    expect(foreignOrigin(undefined, here)).toBeNull();
  });
});
