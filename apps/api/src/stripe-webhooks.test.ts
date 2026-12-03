import { and, eq, getMySubscription, inArray, schema } from '@klang/db';
import { ErrorCode } from '@klang/shared';
import {
  sendStripeWebhook,
  stripeCharge,
  stripeCheckoutSession,
  stripeEvent,
  stripeId,
  stripeInvoice,
  stripePrice,
  stripeSignature,
  stripeSubscription,
  stripeTime,
} from '@klang/shared/stripe-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { revokeSubscriptionsOf } from './billing.js';
import { db, sql } from './db.js';
import { unusedAmount } from './refunds.js';
import { replaceStripeApiForTests, type PaidPayment, type StripeApi } from './stripe-api.js';
import { checkoutParams, returnUrlOf } from './stripe-checkout.js';
import {
  applyStripeSubscription,
  processStripeWebhook,
  receiveStripeWebhook,
} from './stripe-webhooks.js';
import { ORIGIN_KEY, stackOrigin } from './stripe.js';
import { valkey } from './valkey.js';

/**
 * Stripe's webhooks (Klang 0.0.29, docs/06), run in this process with a fake Stripe in place of
 * the calls billing makes (`replaceStripeApiForTests`): no network. Each event is signed with the
 * shared helper and goes through the same steps as `POST /webhooks/stripe` (the signature, the
 * idempotency by `event.id`, the processing), against the development database. A few go
 * through the running API too, to check the route itself.
 *
 * Needs the infrastructure and the API running (`pnpm dev`): the users are created through it.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
const DAY = 24 * 60 * 60;

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `s${suffix}`,
      displayName: 'Stripe',
      email: `s${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { cookie, id: me.id };
}

async function createServer(owner: User): Promise<string> {
  const response = await fetch(`${API}/api/v1/guilds`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: owner.cookie },
    body: JSON.stringify({ name: 'Paid with Stripe' }),
  });
  return ((await response.json()) as { id: string }).id;
}

// --- The fake Stripe ---

const subscriptions = new Map<string, Record<string, unknown>>();
const paymentToSubscription = new Map<string, string>();
let paidPayments: PaidPayment[] = [];
let refunds: Parameters<StripeApi['refund']>[0][] = [];
let creditNotes: Parameters<StripeApi['createCreditNote']>[0][] = [];
let cancelled: string[] = [];
let deletedCustomers: string[] = [];
let reads = 0;
let restore: () => void = () => undefined;

beforeEach(() => {
  refunds = [];
  creditNotes = [];
  cancelled = [];
  deletedCustomers = [];
  paidPayments = [];
  reads = 0;
  restore = replaceStripeApiForTests({
    retrieveSubscription: (id) => {
      reads++;
      return Promise.resolve(subscriptions.get(id) ?? null);
    },
    // As Stripe's: the subscription of the payment's invoice, with the metadata the invoice
    // copied from it.
    subscriptionOfPayment: (paymentIntent) => {
      const id = paymentToSubscription.get(paymentIntent);
      if (id === undefined) return Promise.resolve(null);
      const metadata = (subscriptions.get(id)?.['metadata'] ?? {}) as Record<string, string>;
      return Promise.resolve({ id, metadata });
    },
    paidPaymentsOf: () => Promise.resolve(paidPayments),
    refund: (input) => {
      refunds.push(input);
      return Promise.resolve();
    },
    // The passes here are paid without an invoice (a plain refund); with one, it's a credit
    // note (stripe-refunds.test.ts).
    invoiceOfPayment: () => Promise.resolve(null),
    createCreditNote: (input) => {
      creditNotes.push(input);
      return Promise.resolve();
    },
    cancelSubscription: (id) => {
      const current = subscriptions.get(id);
      if (!current || current['status'] === 'canceled') return Promise.resolve(false);
      subscriptions.set(id, { ...current, status: 'canceled' });
      cancelled.push(id);
      return Promise.resolve(true);
    },
    deleteCustomer: (id) => {
      deletedCustomers.push(id);
      return Promise.resolve();
    },
  });
});
afterEach(() => {
  restore();
});

/** What `POST /webhooks/stripe` does, in this process: whether it was processed. */
async function deliver(event: object): Promise<boolean> {
  const body = JSON.stringify(event);
  const received = await receiveStripeWebhook(body, stripeSignature(body));
  if (received === null) return false;
  await processStripeWebhook(received);
  return true;
}

const PRICES = {
  plus_month: 499,
  plus_year: 4990,
  pro_month: 999,
  pro_year: 9990,
  tier1_month: 499,
  tier2_month: 1199,
} as const;

function price(lookupKey: keyof typeof PRICES, currency = 'eur') {
  return stripePrice({
    lookupKey,
    unitAmount: PRICES[lookupKey],
    currency,
    interval: lookupKey.endsWith('year') ? 'year' : 'month',
    extra: { currency_options: { usd: { unit_amount: PRICES[lookupKey] } } },
  });
}

/** A subscription in the fake Stripe, and the event that announces it. */
function subscribe(
  user: User,
  lookupKey: keyof typeof PRICES,
  options: { guildId?: string; currency?: string; status?: string; origin?: string } = {},
): Record<string, unknown> {
  const subscription = stripeSubscription({
    customer: `cus_test_${user.id}`,
    price: price(lookupKey),
    status: options.status ?? 'active',
    metadata: {
      userId: user.id,
      product: lookupKey.split('_')[0] ?? '',
      ...(options.guildId ? { guildId: options.guildId } : {}),
      ...(options.origin === undefined ? {} : { [ORIGIN_KEY]: options.origin }),
    },
    extra: { currency: options.currency ?? 'eur' },
  });
  subscriptions.set(subscription['id'] as string, subscription);
  return subscription;
}

/** Changes what the fake Stripe says about a subscription (what a re-read will find). */
function change(id: string, changes: Record<string, unknown>): Record<string, unknown> {
  const next = { ...subscriptions.get(id), ...changes };
  subscriptions.set(id, next);
  return next;
}

async function rowOf(id: string) {
  const [row] = await db
    .select()
    .from(schema.subscriptions)
    .where(eq(schema.subscriptions.providerSubscriptionId, id))
    .limit(1);
  return row;
}

async function guildRowOf(id: string) {
  const [row] = await db
    .select()
    .from(schema.guildSubscriptions)
    .where(eq(schema.guildSubscriptions.providerSubscriptionId, id))
    .limit(1);
  return row;
}

async function planOf(user: User) {
  return (await getMySubscription(db, BigInt(user.id)))?.plan ?? 'free';
}

async function tierOf(guildId: string): Promise<number> {
  const [guild] = await db
    .select({ tier: schema.guilds.tier })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, BigInt(guildId)))
    .limit(1);
  return guild?.tier ?? -1;
}

describe('Stripe subscriptions, read again on every event', () => {
  let ana: User;
  beforeAll(async () => {
    ana = await createUser();
  }, 30_000);

  it('bought: Plus arrives from what Stripe says, in its currency and amount', async () => {
    const sub = subscribe(ana, 'plus_month');
    expect(await deliver(stripeEvent('customer.subscription.created', sub))).toBe(true);

    const row = await rowOf(sub['id'] as string);
    expect(row?.provider).toBe('stripe');
    expect(row?.plan).toBe('plus');
    expect(row?.status).toBe('active');
    expect(row?.currency).toBe('eur');
    expect(row?.amount).toBe(499);
    expect(row?.recurringInterval).toBe('month');
    expect(row?.providerCustomerId).toBe(`cus_test_${ana.id}`);
    expect(await planOf(ana)).toBe('plus');
    expect(reads).toBe(1);
  });

  it('upgraded (an update event), unpaid with its grace, paid again, cancelled and ended', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month', { currency: 'usd' });
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    expect((await rowOf(id))?.amount).toBe(499);

    // Upgraded to Pro: the event's object is the old one; what counts is Stripe's.
    change(id, {
      items: { object: 'list', data: [{ ...firstItem(sub), price: price('pro_month') }] },
    });
    await deliver(stripeEvent('customer.subscription.updated', sub));
    expect((await rowOf(id))?.plan).toBe('pro');
    // A price in euros paid in dollars: its `currency_options` amount.
    expect((await rowOf(id))?.currency).toBe('usd');
    expect((await rowOf(id))?.amount).toBe(999);

    // A renewal that fails: unpaid, with the grace counting from the first time.
    change(id, { status: 'past_due' });
    await deliver(
      stripeEvent(
        'invoice.payment_failed',
        stripeInvoice({ customer: `cus_test_${user.id}`, subscription: id, status: 'open' }),
      ),
    );
    const firstSince = (await rowOf(id))?.pastDueSince;
    expect((await rowOf(id))?.status).toBe('past_due');
    expect(firstSince).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 20));
    await deliver(stripeEvent('customer.subscription.updated', subscriptions.get(id) ?? {}));
    expect((await rowOf(id))?.pastDueSince?.getTime()).toBe(firstSince?.getTime());
    // Still has the plan during the grace.
    expect(await planOf(user)).toBe('pro');

    // Paid: active again, a new period.
    const end = stripeTime() + 30 * DAY;
    change(id, {
      status: 'active',
      items: {
        object: 'list',
        data: [{ ...firstItem(sub), price: price('pro_month'), current_period_end: end }],
      },
    });
    await deliver(
      stripeEvent(
        'invoice.paid',
        stripeInvoice({ customer: `cus_test_${user.id}`, subscription: id, status: 'paid' }),
      ),
    );
    expect((await rowOf(id))?.status).toBe('active');
    expect((await rowOf(id))?.pastDueSince).toBeNull();
    expect((await rowOf(id))?.currentPeriodEnd?.getTime()).toBe(end * 1000);

    // Cancelled at the end of the period: benefits until then.
    change(id, { cancel_at_period_end: true });
    await deliver(stripeEvent('customer.subscription.updated', subscriptions.get(id) ?? {}));
    expect((await rowOf(id))?.status).toBe('canceled');
    expect((await rowOf(id))?.cancelAtPeriodEnd).toBe(true);
    expect(await planOf(user)).toBe('pro');

    // Ended: Stripe deletes it (`canceled`).
    change(id, { status: 'canceled' });
    await deliver(stripeEvent('customer.subscription.deleted', subscriptions.get(id) ?? {}));
    expect((await rowOf(id))?.status).toBe('expired');
    expect(await planOf(user)).toBe('free');
  });

  it('out of order or repeated: it ends in what Stripe says last', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month');
    const id = sub['id'] as string;
    // Stripe already has it cancelled; the `created` arrives after the `updated`.
    change(id, { cancel_at_period_end: true });
    const updated = stripeEvent('customer.subscription.updated', subscriptions.get(id) ?? {});
    const created = stripeEvent('customer.subscription.created', sub, {
      created: stripeTime() - 60,
    });
    await deliver(updated);
    await deliver(created);
    expect((await rowOf(id))?.status).toBe('canceled');

    // The same event twice: processed once, Stripe read once.
    reads = 0;
    const again = stripeEvent('customer.subscription.updated', subscriptions.get(id) ?? {});
    expect(await deliver(again)).toBe(true);
    expect(await deliver(again)).toBe(false);
    expect(reads).toBe(1);

    // A copy read earlier than what's stored doesn't overwrite it.
    await applyStripeSubscription(sub, new Date(Date.now() - 60_000));
    expect((await rowOf(id))?.status).toBe('canceled');
  });

  it('an incomplete one (its first payment pending) gives nothing until Stripe says more', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month', { status: 'incomplete' });
    await deliver(stripeEvent('customer.subscription.created', sub));
    expect(await rowOf(sub['id'] as string)).toBeUndefined();
    expect(await planOf(user)).toBe('free');

    // `checkout.session.completed` attaches it once it's active.
    change(sub['id'] as string, { status: 'active' });
    await deliver(
      stripeEvent(
        'checkout.session.completed',
        stripeCheckoutSession({
          customer: `cus_test_${user.id}`,
          mode: 'subscription',
          subscription: sub['id'] as string,
          metadata: { userId: user.id, product: 'plus' },
        }),
      ),
    );
    expect(await planOf(user)).toBe('plus');
  });

  it('without our metadata, the person comes from billing_customers', async () => {
    const user = await createUser();
    const customer = stripeId('cus');
    await db
      .insert(schema.billingCustomers)
      .values({ userId: BigInt(user.id), stripeCustomerId: customer });
    const sub = stripeSubscription({
      customer,
      price: price('plus_year'),
      extra: { currency: 'eur' },
    });
    subscriptions.set(sub['id'] as string, sub);
    await deliver(stripeEvent('customer.subscription.created', sub));
    expect((await rowOf(sub['id'] as string))?.recurringInterval).toBe('year');
    expect(await planOf(user)).toBe('plus');
  });

  it('a change scheduled for the renewal is read from the schedule’s next phase', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'pro_month');
    const id = sub['id'] as string;
    const end = firstItem(sub)['current_period_end'] as number;
    change(id, {
      schedule: {
        id: stripeId('sub_sched'),
        current_phase: { start_date: end - 30 * DAY, end_date: end },
        phases: [
          { start_date: end - 30 * DAY, items: [{ price: price('pro_month') }] },
          { start_date: end, items: [{ price: price('plus_year') }] },
        ],
      },
    });
    await deliver(stripeEvent('customer.subscription.updated', sub));
    const row = await rowOf(id);
    expect(row?.pendingProduct).toBe('plus');
    expect(row?.pendingInterval).toBe('year');
    expect(row?.pendingAppliesAt?.getTime()).toBe(end * 1000);

    // Undone (the second phase removed): cleared.
    change(id, { schedule: null });
    await deliver(stripeEvent('customer.subscription.updated', sub));
    expect((await rowOf(id))?.pendingProduct).toBeNull();
  });

  it('a plan Stripe turns into a tier is not applied', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    change(id, {
      items: { object: 'list', data: [{ ...firstItem(sub), price: price('tier1_month') }] },
    });
    await deliver(stripeEvent('customer.subscription.updated', sub));
    expect(await guildRowOf(id)).toBeUndefined();
    expect((await rowOf(id))?.plan).toBe('plus');
  });

  it('a server tier: the server gets it, and loses it when it ends', async () => {
    const owner = await createUser();
    const guildId = await createServer(owner);
    const sub = subscribe(owner, 'tier2_month', { guildId });
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    expect((await guildRowOf(id))?.provider).toBe('stripe');
    expect((await guildRowOf(id))?.providerCustomerId).toBe(`cus_test_${owner.id}`);
    expect(await tierOf(guildId)).toBe(2);

    change(id, { status: 'canceled' });
    await deliver(stripeEvent('customer.subscription.deleted', sub));
    expect(await tierOf(guildId)).toBe(0);
  });
});

describe('refunds and disputes revoke at once, and for good', () => {
  it('a full refund: expired, cancelled in Stripe, and Stripe saying it’s alive changes nothing', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'pro_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    const paymentIntent = stripeId('pi');
    paymentToSubscription.set(paymentIntent, id);

    // A partial refund (prorated) doesn't revoke.
    await deliver(
      stripeEvent(
        'charge.refunded',
        stripeCharge({
          customer: `cus_test_${user.id}`,
          amount: 999,
          amountRefunded: 300,
          paymentIntent,
        }),
      ),
    );
    expect((await rowOf(id))?.status).toBe('active');

    await deliver(
      stripeEvent(
        'charge.refunded',
        stripeCharge({
          customer: `cus_test_${user.id}`,
          amount: 999,
          amountRefunded: 999,
          paymentIntent,
        }),
      ),
    );
    expect((await rowOf(id))?.status).toBe('expired');
    expect((await rowOf(id))?.refundedAt).toBeInstanceOf(Date);
    expect(cancelled).toEqual([id]);
    expect(await planOf(user)).toBe('free');

    change(id, { status: 'active' });
    await deliver(stripeEvent('customer.subscription.updated', sub));
    expect((await rowOf(id))?.status).toBe('expired');
  });

  it('a dispute revokes the same way', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    const paymentIntent = stripeId('pi');
    paymentToSubscription.set(paymentIntent, id);
    await deliver(
      stripeEvent('charge.dispute.created', {
        id: stripeId('dp'),
        object: 'dispute',
        charge: stripeId('ch'),
        payment_intent: paymentIntent,
        amount: 499,
        reason: 'fraudulent',
        status: 'needs_response',
      }),
    );
    expect((await rowOf(id))?.status).toBe('expired');
    expect(cancelled).toEqual([id]);
  });
});

describe('the Overture Pass with Stripe', () => {
  const payments: string[] = [];

  /** Removes the passes these tests made, and leaves the counter after the last one remaining. */
  async function cleanUp(): Promise<void> {
    if (payments.length === 0) return;
    const removed = await sql<{ number: number; user_id: string | null }[]>`
      delete from overture_passes where provider_payment_id in ${sql(payments)}
      returning number, user_id`;
    const users = removed.flatMap((p) => (p.user_id === null ? [] : [p.user_id]));
    if (users.length > 0) {
      await sql`update users set overture_badge = null where id in ${sql(users)}`;
    }
    await sql`update overture_counter set next_number = (select coalesce(max(number), 0) + 1 from overture_passes) where id = 1`;
  }
  afterAll(cleanUp);

  function paidSession(user: User, paymentIntent: string, status: 'paid' | 'unpaid' = 'paid') {
    payments.push(paymentIntent);
    return stripeCheckoutSession({
      customer: `cus_test_${user.id}`,
      mode: 'payment',
      paymentIntent,
      paymentStatus: status,
      amountTotal: 24_900,
      currency: 'eur',
      metadata: { userId: user.id, product: 'overture' },
      extra: { total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: 0 } },
    });
  }

  async function passOf(user: User) {
    const [pass] = await db
      .select()
      .from(schema.overturePasses)
      .where(eq(schema.overturePasses.userId, BigInt(user.id)))
      .limit(1);
    return pass;
  }

  it('paid: the number, Pro, and the slot released; unpaid yet: nothing', async () => {
    const user = await createUser();
    await valkey.zadd('overture:holds', Date.now() + 60_000, user.id);
    const paymentIntent = stripeId('pi');
    await deliver(
      stripeEvent('checkout.session.completed', paidSession(user, paymentIntent, 'unpaid')),
    );
    expect(await passOf(user)).toBeUndefined();

    await deliver(
      stripeEvent('checkout.session.async_payment_succeeded', paidSession(user, paymentIntent)),
    );
    const pass = await passOf(user);
    expect(pass?.provider).toBe('stripe');
    expect(pass?.providerPaymentId).toBe(paymentIntent);
    expect(pass?.amount).toBe(24_900);
    expect(pass?.currency).toBe('eur');
    expect(await planOf(user)).toBe('pro');
    expect(await valkey.zscore('overture:holds', user.id)).toBeNull();
    expect(refunds).toEqual([]);

    // A full refund of that payment revokes it.
    await deliver(
      stripeEvent(
        'charge.refunded',
        stripeCharge({
          customer: `cus_test_${user.id}`,
          amount: 24_900,
          amountRefunded: 24_900,
          paymentIntent,
        }),
      ),
    );
    expect((await passOf(user))?.status).toBe('revoked');
  });

  it('a second pass for the same account is refunded in full, as a duplicate', async () => {
    const user = await createUser();
    await deliver(stripeEvent('checkout.session.completed', paidSession(user, stripeId('pi'))));
    const second = stripeId('pi');
    await deliver(stripeEvent('checkout.session.completed', paidSession(user, second)));
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.paymentIntent).toBe(second);
    expect(refunds[0]?.amount).toBeUndefined();
    expect(refunds[0]?.reason).toBe('duplicate');
    expect(refunds[0]?.idempotencyKey).toBe(`klang:refund-in-full:${second}`);
  });

  it('sold out: the payment is refunded in full and there’s no pass', async () => {
    const user = await createUser();
    const [before] = await sql<
      { next_number: number }[]
    >`select next_number from overture_counter where id = 1`;
    await sql`update overture_counter set next_number = 501 where id = 1`;
    try {
      const paymentIntent = stripeId('pi');
      await deliver(stripeEvent('checkout.session.completed', paidSession(user, paymentIntent)));
      expect(await passOf(user)).toBeUndefined();
      expect(refunds.map((r) => r.paymentIntent)).toEqual([paymentIntent]);
    } finally {
      await sql`update overture_counter set next_number = ${before?.next_number ?? 1} where id = 1`;
    }
  });

  it('an expired checkout gives its slot back', async () => {
    const userId = `9${Date.now().toString()}`;
    await valkey.zadd('overture:holds', Date.now() + 60_000, userId);
    await deliver(
      stripeEvent(
        'checkout.session.expired',
        stripeCheckoutSession({
          customer: stripeId('cus'),
          mode: 'payment',
          status: 'expired',
          paymentStatus: 'unpaid',
          metadata: { userId, product: 'overture' },
        }),
      ),
    );
    expect(await valkey.zscore('overture:holds', userId)).toBeNull();
  });

  it('buying it while paying Plus: Plus ends now and its unused part is refunded', async () => {
    const user = await createUser();
    const start = stripeTime() - 10 * DAY;
    const end = start + 30 * DAY;
    const sub = stripeSubscription({
      customer: `cus_test_${user.id}`,
      price: price('plus_month'),
      currentPeriodStart: start,
      currentPeriodEnd: end,
      metadata: { userId: user.id, product: 'plus' },
      extra: { currency: 'eur' },
    });
    subscriptions.set(sub['id'] as string, sub);
    await deliver(stripeEvent('customer.subscription.created', sub));
    const invoiceId = stripeId('in');
    paidPayments = [
      {
        invoiceId,
        paymentIntent: stripeId('pi'),
        amountPaid: 499,
        amountRefunded: 0,
        currency: 'eur',
        paidAt: start * 1000,
      },
    ];
    await deliver(stripeEvent('checkout.session.completed', paidSession(user, stripeId('pi'))));
    expect(cancelled).toEqual([sub['id']]);
    // The renewal paid an invoice: it's refunded with a credit note on it (0.0.29, U4).
    expect(refunds).toEqual([]);
    expect(creditNotes).toHaveLength(1);
    expect(creditNotes[0]?.invoiceId).toBe(invoiceId);
    // 20 of 30 days unused: two thirds of 4.99 (give or take the seconds the test takes).
    expect(creditNotes[0]?.amount).toBeGreaterThanOrEqual(331);
    expect(creditNotes[0]?.amount).toBeLessThanOrEqual(333);
    expect((await rowOf(sub['id'] as string))?.status).toBe('expired');
    expect(await planOf(user)).toBe('pro');
  });
});

describe('another stack’s events change nothing (0.0.30)', () => {
  /** Another local stack on the same Stripe test account (its `stripe listen` gets ours too). */
  const OTHER = 'http://localhost:5999';

  async function stored(eventId: string) {
    const [row] = await db
      .select()
      .from(schema.processedWebhooks)
      .where(eq(schema.processedWebhooks.eventId, eventId))
      .limit(1);
    return row;
  }

  it('a subscription of another origin: not read, not applied, stored as ignored', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month', { origin: OTHER });
    const id = sub['id'] as string;
    const created = stripeEvent('customer.subscription.created', sub);
    expect(await deliver(created)).toBe(true);
    expect(await rowOf(id)).toBeUndefined();
    expect(reads).toBe(0);
    const row = await stored(created.id);
    expect(row?.processedAt).toBeInstanceOf(Date);
    expect(row?.error).toBe(`ignored: created by another stack (${OTHER})`);

    // Its invoices carry its metadata: not read either.
    await deliver(
      stripeEvent(
        'invoice.paid',
        stripeInvoice({
          customer: `cus_test_${user.id}`,
          subscription: id,
          subscriptionMetadata: sub['metadata'] as Record<string, string>,
        }),
      ),
    );
    expect(reads).toBe(0);
    // An event that doesn't say (an invoice from before 0.0.30): the re-read does, and stops.
    await deliver(
      stripeEvent(
        'invoice.paid',
        stripeInvoice({ customer: `cus_test_${user.id}`, subscription: id }),
      ),
    );
    expect(reads).toBe(1);
    expect(await rowOf(id)).toBeUndefined();
    expect(await planOf(user)).toBe('free');
  });

  it('a full refund or a dispute of another origin’s subscription cancels nothing', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'pro_month', { origin: OTHER });
    const id = sub['id'] as string;
    const paymentIntent = stripeId('pi');
    paymentToSubscription.set(paymentIntent, id);
    // The charge of a subscription's invoice carries no metadata: its invoice says the origin.
    const refunded = stripeEvent(
      'charge.refunded',
      stripeCharge({
        customer: `cus_test_${user.id}`,
        amount: 999,
        amountRefunded: 999,
        paymentIntent,
      }),
    );
    await deliver(refunded);
    await deliver(
      stripeEvent('charge.dispute.created', {
        id: stripeId('dp'),
        object: 'dispute',
        amount: 999,
        charge: stripeId('ch'),
        payment_intent: paymentIntent,
        reason: 'fraudulent',
        status: 'needs_response',
        metadata: {},
      }),
    );
    expect(cancelled).toEqual([]);
    expect(subscriptions.get(id)?.['status']).toBe('active');
    expect((await stored(refunded.id))?.error).toMatch(/^ignored: /);
  });

  it('the Overture Pass of another stack’s account is not refunded', async () => {
    // What happened in 0.0.29: the account doesn't exist here, and the pass was refunded.
    const missing = `9${Date.now().toString()}`;
    const session = (origin: string | null) =>
      stripeCheckoutSession({
        customer: stripeId('cus'),
        mode: 'payment',
        paymentIntent: stripeId('pi'),
        amountTotal: 24_900,
        currency: 'eur',
        metadata: {
          userId: missing,
          product: 'overture',
          ...(origin === null ? {} : { [ORIGIN_KEY]: origin }),
        },
        extra: { total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: 0 } },
      });
    await deliver(stripeEvent('checkout.session.completed', session(OTHER)));
    expect(refunds).toEqual([]);

    // The same of this stack, or from before 0.0.30, is refunded as always.
    await deliver(stripeEvent('checkout.session.completed', session(stackOrigin())));
    await deliver(stripeEvent('checkout.session.completed', session(null)));
    expect(refunds).toHaveLength(2);
  });

  it('an expired checkout of another stack doesn’t free a slot here', async () => {
    const userId = `9${Date.now().toString()}`;
    await valkey.zadd('overture:holds', Date.now() + 60_000, userId);
    try {
      await deliver(
        stripeEvent(
          'checkout.session.expired',
          stripeCheckoutSession({
            customer: stripeId('cus'),
            mode: 'payment',
            status: 'expired',
            paymentStatus: 'unpaid',
            metadata: { userId, product: 'overture', [ORIGIN_KEY]: OTHER },
          }),
        ),
      );
      expect(await valkey.zscore('overture:holds', userId)).not.toBeNull();
    } finally {
      await valkey.zrem('overture:holds', userId);
    }
  });

  it('this stack’s own origin is applied as always', async () => {
    const user = await createUser();
    const sub = subscribe(user, 'plus_month', { origin: stackOrigin() });
    await deliver(stripeEvent('customer.subscription.created', sub));
    expect((await rowOf(sub['id'] as string))?.plan).toBe('plus');
    expect(await planOf(user)).toBe('plus');
  });
});

describe('deleting the account', () => {
  it('cancels in Stripe, without a refund, and deletes the customer', async () => {
    const user = await createUser();
    const customer = stripeId('cus');
    await db
      .insert(schema.billingCustomers)
      .values({ userId: BigInt(user.id), stripeCustomerId: customer });
    const sub = subscribe(user, 'plus_month');
    await deliver(stripeEvent('customer.subscription.created', sub));

    await revokeSubscriptionsOf(BigInt(user.id));
    expect(cancelled).toEqual([sub['id']]);
    expect(refunds).toEqual([]);
    expect(deletedCustomers).toEqual([customer]);
    expect((await rowOf(sub['id'] as string))?.status).toBe('expired');
    const left = await db
      .select()
      .from(schema.billingCustomers)
      .where(eq(schema.billingCustomers.userId, BigInt(user.id)))
      .limit(1);
    expect(left).toEqual([]);
  });
});

describe('the route, POST /webhooks/stripe (the running API)', () => {
  it('a bad or stale signature: 403 and nothing stored', async () => {
    const event = stripeEvent('checkout.session.expired', { id: stripeId('cs_test') });
    const wrong = await sendStripeWebhook(API, event, { secret: 'whsec_not_ours' });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code: number }).code).toBe(ErrorCode.UNAUTHENTICATED);
    const stale = await sendStripeWebhook(API, event, { timestamp: stripeTime() - 10 * 60 });
    expect(stale.status).toBe(403);
    const missing = await sendStripeWebhook(API, event, { signature: '' });
    expect(missing.status).toBe(403);
    const stored = await db
      .select()
      .from(schema.processedWebhooks)
      .where(eq(schema.processedWebhooks.eventId, event.id))
      .limit(1);
    expect(stored).toEqual([]);
  });

  it('signed: 200 at once, stored once as Stripe’s, and processed (a pass slot released)', async () => {
    const userId = `8${Date.now().toString()}`;
    await valkey.zadd('overture:holds', Date.now() + 60_000, userId);
    const event = stripeEvent(
      'checkout.session.expired',
      stripeCheckoutSession({
        customer: stripeId('cus'),
        mode: 'payment',
        status: 'expired',
        paymentStatus: 'unpaid',
        metadata: { userId, product: 'overture' },
      }),
    );
    expect((await sendStripeWebhook(API, event)).status).toBe(200);
    expect((await sendStripeWebhook(API, event)).status).toBe(200);
    const deadline = Date.now() + 5000;
    while ((await valkey.zscore('overture:holds', userId)) !== null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await valkey.zscore('overture:holds', userId)).toBeNull();
    const stored = await db
      .select()
      .from(schema.processedWebhooks)
      .where(
        and(
          eq(schema.processedWebhooks.eventId, event.id),
          inArray(schema.processedWebhooks.provider, ['stripe']),
        ),
      )
      .limit(2);
    expect(stored).toHaveLength(1);
  });
});

describe('the Checkout session (pure)', () => {
  const input = {
    userId: 1n,
    email: 'a@example.com',
    lookupKey: 'tier1_month' as const,
    mode: 'subscription' as const,
    metadata: { userId: '1', product: 'tier1', guildId: '2' },
    returnUrl: new URL('https://app.klang.gg/subscription?server=2'),
    language: 'pt-BR' as const,
    customerId: 'cus_1',
    priceId: 'price_1',
  };

  it('for Elements, with tax, the language, and the metadata on the subscription too', () => {
    const params = checkoutParams(input, null);
    expect(params.ui_mode).toBe('elements');
    // Only the embedded page takes these: with Elements the web decides when to leave the page
    // (`confirm({ redirect: 'if_required' })`) and paints the form itself.
    expect('redirect_on_completion' in params).toBe(false);
    expect('branding_settings' in params).toBe(false);
    // What tax needs: the Payment Element asks for the country and postal code, kept on the
    // customer.
    expect(params.billing_address_collection).toBe('auto');
    expect(params.customer_update).toEqual({ address: 'auto' });
    expect(params.automatic_tax).toEqual({ enabled: true });
    expect(params.locale).toBe('pt-BR');
    expect(params.customer).toBe('cus_1');
    expect(params.line_items).toEqual([{ price: 'price_1', quantity: 1 }]);
    // With this stack's origin (0.0.30): another stack's `stripe listen` leaves it alone.
    const metadata = { ...input.metadata, [ORIGIN_KEY]: stackOrigin() };
    expect(params.metadata).toEqual(metadata);
    expect('subscription_data' in params && params.subscription_data).toEqual({ metadata });
    // Discount codes typed in Klang's dialog (0.0.30).
    expect(params.allow_promotion_codes).toBe(true);
    // No currency yet: Stripe picks euros or dollars by where the buyer is.
    expect('currency' in params).toBe(false);
    // The template goes as it is, for Stripe to fill in.
    expect(params.return_url).toBe(
      'https://app.klang.gg/subscription?server=2&session_id={CHECKOUT_SESSION_ID}',
    );
  });

  it('a customer who already pays in dollars stays in dollars; the pass is one payment', () => {
    expect(checkoutParams(input, 'usd')).toMatchObject({ currency: 'usd' });
    const pass = checkoutParams(
      {
        ...input,
        mode: 'payment',
        lookupKey: 'overture',
        metadata: { userId: '1', product: 'overture' },
        expiresAt: new Date(1_900_000_000_000),
      },
      'eur',
    );
    expect(pass).toMatchObject({
      mode: 'payment',
      currency: 'eur',
      expires_at: 1_900_000_000,
      payment_intent_data: {
        metadata: { userId: '1', product: 'overture', [ORIGIN_KEY]: stackOrigin() },
      },
      invoice_creation: {
        enabled: true,
        invoice_data: { metadata: { [ORIGIN_KEY]: stackOrigin() } },
      },
      allow_promotion_codes: true,
    });
    expect('subscription_data' in pass).toBe(false);
    expect(returnUrlOf(new URL('https://app.klang.gg/subscription'))).toBe(
      'https://app.klang.gg/subscription?session_id={CHECKOUT_SESSION_ID}',
    );
  });

  it('the prorated part of a payment', () => {
    const period = { start: 0, end: 30 * DAY * 1000 };
    const paid = { amountPaid: 999, amountRefunded: 0, paidAt: 0 };
    expect(unusedAmount(paid, period, 10 * DAY * 1000)).toBe(666);
    // An upgrade paid on day 15: counts from then.
    expect(unusedAmount({ ...paid, paidAt: 15 * DAY * 1000 }, period, 20 * DAY * 1000)).toBe(666);
    // Already partly refunded, or a payment of an older period: less, or nothing.
    expect(unusedAmount({ ...paid, amountRefunded: 499 }, period, 10 * DAY * 1000)).toBe(333);
    expect(unusedAmount({ ...paid, paidAt: -40 * DAY * 1000 }, period, 10 * DAY * 1000)).toBe(0);
    expect(unusedAmount(paid, period, 31 * DAY * 1000)).toBe(0);
  });
});

function firstItem(sub: Record<string, unknown>): Record<string, unknown> {
  const items = sub['items'] as { data: Record<string, unknown>[] };
  return items.data[0] ?? {};
}
