import { describe, expect, it } from 'vitest';

import { passCheckoutSchema } from './overture.js';
import {
  CURRENCIES,
  billingSchema,
  createCheckoutSchema,
  currencyForCountry,
  formatPrice,
  hasActivePayment,
  saleCurrencyOf,
  type MySubscription,
} from './subscriptions.js';

const now = Date.parse('2026-10-09T12:00:00Z');
const before = new Date(now - 1000).toISOString();
const after = new Date(now + 1000).toISOString();

function mine(overrides: Partial<MySubscription>): MySubscription {
  return {
    plan: 'plus',
    purchased: 'plus',
    status: 'active',
    recurringInterval: 'month',
    currentPeriodEnd: after,
    cancelAtPeriodEnd: false,
    pastDueUntil: null,
    boostedGuildId: null,
    gift: null,
    overture: null,
    pendingChange: null,
    ...overrides,
  };
}

describe('hasActivePayment', () => {
  it('follows the "has perks" rules', () => {
    expect(hasActivePayment(mine({}), now)).toBe(true);
    expect(hasActivePayment(mine({ status: 'canceled', currentPeriodEnd: after }), now)).toBe(true);
    expect(hasActivePayment(mine({ status: 'canceled', currentPeriodEnd: before }), now)).toBe(
      false,
    );
    expect(hasActivePayment(mine({ status: 'past_due', pastDueUntil: after }), now)).toBe(true);
    expect(hasActivePayment(mine({ status: 'past_due', pastDueUntil: before }), now)).toBe(false);
    expect(hasActivePayment(mine({ status: 'expired' }), now)).toBe(false);
  });

  it('a plan that is only a gift is not a payment', () => {
    expect(
      hasActivePayment(
        mine({
          plan: 'pro',
          purchased: null,
          status: 'expired',
          gift: { plan: 'pro', until: null },
        }),
        now,
      ),
    ).toBe(false);
    expect(hasActivePayment(null, now)).toBe(false);
  });
});

describe('the currencies (0.0.29, S2: euros and dollars with the same number)', () => {
  it('sells in euros and dollars, and reads them in any case', () => {
    expect(CURRENCIES).toEqual(['EUR', 'USD']);
    expect(saleCurrencyOf('eur')).toBe('EUR');
    expect(saleCurrencyOf('USD')).toBe('USD');
    // Polar's sandbox tests in pounds, or nothing at all: not ours.
    expect(saleCurrencyOf('gbp')).toBeNull();
    expect(saleCurrencyOf(null)).toBeNull();
  });

  it('euros in Europe (the Union, the EEA, Switzerland, the UK), dollars elsewhere', () => {
    for (const country of ['ES', 'de', 'FR', 'IE', 'NO', 'CH', 'GB', 'AD', 'XK']) {
      expect(currencyForCountry(country), country).toBe('EUR');
    }
    for (const country of ['US', 'CA', 'MX', 'BR', 'JP', 'TR', 'UA', 'AU']) {
      expect(currencyForCountry(country), country).toBe('USD');
    }
    // Unknown (no Cloudflare header, Tor's `T1`): dollars.
    expect(currencyForCountry(null)).toBe('USD');
    expect(currencyForCountry('T1')).toBe('USD');
  });

  it('the same number in both: 4,99 € and $4.99', () => {
    const clean = (text: string) => text.replace(/\s/g, ' ');
    expect(clean(formatPrice(499, 'es-ES', 'EUR'))).toBe('4,99 €');
    expect(clean(formatPrice(499, 'en', 'USD'))).toBe('$4.99');
  });
});

describe('buying with Stripe (0.0.29): what crosses the API', () => {
  it('the order and nothing else: the form’s look is the web’s alone', () => {
    const order = { product: 'plus', interval: 'month' } as const;
    expect(createCheckoutSchema.parse(order)).toEqual(order);
    // The colours an older web sent are dropped, valid or not, and the order still goes.
    for (const appearance of [
      { background: '#1c1c21', button: '#6D4AFF' },
      { background: 'red' },
    ]) {
      expect(createCheckoutSchema.parse({ ...order, appearance })).toEqual(order);
      expect(passCheckoutSchema.parse({ appearance })).toEqual({});
    }
  });

  it('the billing currency, null from an API that does not send it', () => {
    const billing = { subscription: null, servers: [], available: true };
    expect(billingSchema.parse(billing).currency).toBeNull();
    expect(billingSchema.parse({ ...billing, currency: 'EUR' }).currency).toBe('EUR');
    expect(billingSchema.safeParse({ ...billing, currency: 'GBP' }).success).toBe(false);
  });
});
