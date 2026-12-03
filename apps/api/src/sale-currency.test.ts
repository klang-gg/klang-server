import { eq, schema } from '@klang/db';
import { billingSchema } from '@klang/shared';
import { afterAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { countryFrom, paidCurrencyOf, saleCurrencyFor } from './sale-currency.js';
import { checkoutParams } from './stripe-checkout.js';

/**
 * The currency prices are shown and charged in (Klang
 * 0.0.29, U5; docs/06, "Moneda"). The pure part needs nothing; the rest, the development
 * database and the running API (`pnpm dev`), which creates the users.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
const CLOUDFLARE_IP = '104.16.0.1';

describe('the country Cloudflare says (pure)', () => {
  it('only from Cloudflare, behind Cloudflare, and only a real country', () => {
    expect(countryFrom(CLOUDFLARE_IP, 'es', true)).toBe('ES');
    // Someone who reached the API without Cloudflare can write any header.
    expect(countryFrom('203.0.113.9', 'ES', true)).toBeNull();
    expect(countryFrom(CLOUDFLARE_IP, 'ES', false)).toBeNull();
    // Unknown, Tor, garbage or missing.
    for (const header of ['XX', 'T1', 'ESP', '', undefined, ['ES']]) {
      expect(countryFrom(CLOUDFLARE_IP, header, true), String(header)).toBeNull();
    }
  });
});

describe('the Checkout session: currency (pure)', () => {
  const input = {
    userId: 1n,
    email: 'a@example.com',
    lookupKey: 'plus_month' as const,
    mode: 'subscription' as const,
    metadata: { userId: '1', product: 'plus' },
    returnUrl: new URL('https://app.klang.gg/subscription'),
    language: 'es' as const,
    customerId: 'cus_1',
    priceId: 'price_1',
  };

  it('charges in the currency the web showed: the customer’s first, then the country’s', () => {
    expect(checkoutParams({ ...input, country: 'ES' }, null)).toMatchObject({ currency: 'eur' });
    expect(checkoutParams({ ...input, country: 'US' }, null)).toMatchObject({ currency: 'usd' });
    // A customer who already pays in dollars stays in dollars, wherever they are now.
    expect(checkoutParams({ ...input, country: 'ES' }, 'usd')).toMatchObject({ currency: 'usd' });
    // Nothing known: Stripe picks.
    expect('currency' in checkoutParams({ ...input, country: null }, null)).toBe(false);
  });

  it('no colours on the session: the web styles Stripe’s fields itself', () => {
    const params = checkoutParams(input, null);
    expect(params.ui_mode).toBe('elements');
    expect('branding_settings' in params).toBe(false);
  });
});

describe('the currency someone pays in (database)', () => {
  const created: bigint[] = [];

  afterAll(async () => {
    for (const id of created) {
      await db.delete(schema.subscriptions).where(eq(schema.subscriptions.id, id));
    }
  });

  async function createUser(): Promise<{ cookie: string; id: bigint }> {
    const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
      method: 'POST',
      headers: ORIGIN,
      body: '{}',
    });
    if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
    const cookie = signUp.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
      id: string;
    };
    return { cookie, id: BigInt(me.id) };
  }

  async function subscription(
    userId: bigint,
    provider: 'polar' | 'stripe',
    currency: string,
  ): Promise<void> {
    const id = (BigInt(Date.now()) << 22n) | BigInt(Math.floor(Math.random() * 4_000_000));
    created.push(id);
    await db.insert(schema.subscriptions).values({
      id,
      userId,
      provider,
      providerSubscriptionId: `sub_u5${id.toString(36)}`,
      providerCustomerId: `cus_u5${id.toString(36)}`,
      plan: 'plus',
      status: 'expired',
      currency,
    });
  }

  it('what was paid with Stripe fixes it; Polar’s history and the country don’t', async () => {
    const ana = await createUser();
    expect(await paidCurrencyOf(ana.id)).toBeNull();
    expect(await saleCurrencyFor(ana.id, 'DE')).toBe('EUR');
    expect(await saleCurrencyFor(ana.id, 'MX')).toBe('USD');
    expect(await saleCurrencyFor(ana.id, null)).toBeNull();

    // Polar charged in dollars before 0.0.29: a Stripe customer starts afresh.
    await subscription(ana.id, 'polar', 'usd');
    expect(await paidCurrencyOf(ana.id)).toBeNull();

    // Paid in euros with Stripe: euros even from Mexico (Stripe refuses a second currency).
    await subscription(ana.id, 'stripe', 'eur');
    expect(await saleCurrencyFor(ana.id, 'MX')).toBe('EUR');

    // GET /billing says it (here, without Cloudflare: no country).
    const response = await fetch(`${API}/api/v1/billing`, { headers: { cookie: ana.cookie } });
    expect(response.status).toBe(200);
    expect(billingSchema.parse(await response.json()).currency).toBe('EUR');
  });

  it('without anything paid nor Cloudflare, GET /billing has no currency', async () => {
    const luis = await createUser();
    const response = await fetch(`${API}/api/v1/billing`, {
      // A forged header from outside Cloudflare counts for nothing.
      headers: { cookie: luis.cookie, 'cf-ipcountry': 'ES' },
    });
    expect(billingSchema.parse(await response.json()).currency).toBeNull();
  });
});
