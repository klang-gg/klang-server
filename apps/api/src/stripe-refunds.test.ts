import { randomUUID } from 'node:crypto';

import { and, desc, eq, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';
import {
  stripeEvent,
  stripeId,
  stripeInvoice,
  stripePrice,
  stripeSignature,
  stripeSubscription,
  stripeTime,
} from '@klang/shared/stripe-testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  cancelSubscriptionAtPeriodEnd,
  refundCharge,
  revokeNow,
  subscriptionDetails,
  subscriptionPayments,
  userPayments,
} from './admin-billing.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { endGuildPaidTiers } from './guild-paid-tiers.js';
import { cancelAndRefundRemainder, refundPaymentInFull, refundableOf } from './refunds.js';
import { deleteGuild } from './servers.js';
import {
  replaceStripeApiForTests,
  type PaidPayment,
  type StripeApi,
  type StripeChargeInfo,
  type StripeInvoiceInfo,
} from './stripe-api.js';
import { replaceStripeManagementForTests } from './stripe-manage.js';
import { processStripeWebhook, receiveStripeWebhook } from './stripe-webhooks.js';

/**
 * Refunds and the staff panel on Stripe (Klang 0.0.29, U4; docs/06), in this process with a fake
 * Stripe (`replaceStripeApiForTests`): what has an invoice is refunded with a credit note, the
 * amounts (partial, whole, more than what's left), deleting a server with a paid tier and its
 * 502, revoking and cancelling, the panel's payments and the history of Stripe's events, and
 * Polar's rows left alone. Who may call the routes is in admin-billing.test.ts, against the
 * running API.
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
      username: `r${suffix}`,
      displayName: 'Refunds',
      email: `r${suffix}@example.com`,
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
    body: JSON.stringify({ name: 'Tier to refund' }),
  });
  return ((await response.json()) as { id: string }).id;
}

// --- The fake Stripe ---

const subscriptions = new Map<string, Record<string, unknown>>();
const invoices = new Map<string, StripeInvoiceInfo>();
const charges = new Map<string, StripeChargeInfo>();
let paidPayments: PaidPayment[] = [];
let refunds: Parameters<StripeApi['refund']>[0][] = [];
let creditNotes: Parameters<StripeApi['createCreditNote']>[0][] = [];
let cancelled: string[] = [];
let creditNoteCalls = 0;
/** The call to `createCreditNote` with this number fails, as if Stripe didn't answer. */
let failingCreditNote: number | null = null;
/** The next call to `createCreditNote` fails. */
function failNextCreditNote(): void {
  failingCreditNote = creditNoteCalls + 1;
}
let restore: () => void = () => undefined;
let restoreManagement: () => void = () => undefined;
/** What the management calls did (stripe-manage.ts), in order. */
let managed: string[] = [];

beforeEach(() => {
  refunds = [];
  creditNotes = [];
  cancelled = [];
  paidPayments = [];
  creditNoteCalls = 0;
  failingCreditNote = null;
  managed = [];
  // The staff's "cancel at the end" is the person's own (stripe-manage.ts).
  restoreManagement = replaceStripeManagementForTests({
    retrieveSubscription: (id) => Promise.resolve(subscriptions.get(id) ?? null),
    releaseSchedule: (id) => {
      managed.push(`release ${id}`);
      for (const [subId, sub] of subscriptions) {
        if (sub['schedule'] === id) subscriptions.set(subId, { ...sub, schedule: null });
      }
      return Promise.resolve();
    },
    updateSubscription: (id, params) => {
      const current = subscriptions.get(id) ?? {};
      if (current['schedule']) return Promise.reject(new Error('It has a schedule.'));
      managed.push(`update ${id}`);
      const next = { ...current, cancel_at_period_end: params.cancel_at_period_end };
      subscriptions.set(id, next);
      return Promise.resolve(next);
    },
  });
  restore = replaceStripeApiForTests({
    retrieveSubscription: (id) => Promise.resolve(subscriptions.get(id) ?? null),
    paidPaymentsOf: () =>
      // What Stripe would say: each credit note made so far marks its invoice.
      Promise.resolve(
        paidPayments.map((p) => ({
          ...p,
          marks: creditNotes
            .filter((n) => n.invoiceId === p.invoiceId)
            .map((n) => n.metadata['klang'] ?? ''),
        })),
      ),
    refund: (input) => {
      refunds.push(input);
      return Promise.resolve();
    },
    createCreditNote: (input) => {
      creditNoteCalls++;
      if (creditNoteCalls === failingCreditNote) {
        return Promise.reject(Object.assign(new Error('Stripe is down'), { statusCode: 500 }));
      }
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
    invoiceOfPayment: (paymentIntent) =>
      Promise.resolve(
        [...invoices.values()].find((i) => i.paymentIntents.includes(paymentIntent)) ?? null,
      ),
    retrieveCharge: (id) => Promise.resolve(charges.get(id) ?? null),
    listCharges: (customer, { limit, after, since }) => {
      const all = [...charges.values()]
        .filter((c) => c.customer === customer && (since === undefined || c.createdAt >= since))
        .sort((a, b) => b.createdAt - a.createdAt);
      const from = after === undefined ? 0 : all.findIndex((c) => c.id === after) + 1;
      return Promise.resolve({
        items: all.slice(from, from + limit),
        hasMore: all.length > from + limit,
      });
    },
    listInvoices: (of, { limit, after, from, to }) => {
      const all = [...invoices.values()]
        .filter((i) =>
          'customer' in of ? i.customer === of.customer : i.subscription === of.subscription,
        )
        .filter(
          (i) => (from === undefined || i.createdAt >= from) && (to ?? Infinity) >= i.createdAt,
        )
        .sort((a, b) => b.createdAt - a.createdAt);
      const start = after === undefined ? 0 : all.findIndex((i) => i.id === after) + 1;
      return Promise.resolve({
        items: all.slice(start, start + limit),
        hasMore: all.length > start + limit,
      });
    },
  });
});
afterEach(() => {
  restore();
  restoreManagement();
});

/** What `POST /webhooks/stripe` does, in this process. */
async function deliver(event: object): Promise<void> {
  const body = JSON.stringify(event);
  const received = await receiveStripeWebhook(body, stripeSignature(body));
  if (received !== null) await processStripeWebhook(received);
}

function subscribe(
  user: User,
  lookupKey: 'plus_month' | 'tier1_month',
  options: { guildId?: string; start?: number } = {},
): Record<string, unknown> {
  const start = options.start ?? stripeTime() - 10 * DAY;
  const sub = stripeSubscription({
    customer: `cus_refunds_${user.id}`,
    price: stripePrice({
      lookupKey,
      unitAmount: 499,
      currency: 'eur',
      extra: { currency_options: { usd: { unit_amount: 499 } } },
    }),
    currentPeriodStart: start,
    currentPeriodEnd: start + 30 * DAY,
    metadata: {
      userId: user.id,
      product: lookupKey.split('_')[0] ?? '',
      ...(options.guildId ? { guildId: options.guildId } : {}),
    },
    extra: { currency: 'eur' },
  });
  subscriptions.set(sub['id'] as string, sub);
  return sub;
}

/** A paid invoice and the charge that paid it, in the fake Stripe. */
function paid(input: {
  readonly customer: string;
  readonly subscription?: string | null;
  readonly amount?: number;
  readonly refunded?: number;
  readonly credited?: number;
  readonly createdAt?: number;
  readonly invoice?: boolean;
}): { charge: StripeChargeInfo; invoice: StripeInvoiceInfo | null } {
  const amount = input.amount ?? 499;
  const createdAt = input.createdAt ?? Date.now();
  const paymentIntent = stripeId('pi');
  const charge: StripeChargeInfo = {
    id: stripeId('ch'),
    paymentIntent,
    customer: input.customer,
    amount,
    amountRefunded: input.refunded ?? 0,
    currency: 'eur',
    status: 'succeeded',
    disputed: false,
    description: 'Subscription creation',
    createdAt,
    refunds: [],
  };
  charges.set(charge.id, charge);
  if (input.invoice === false) return { charge, invoice: null };
  const invoice: StripeInvoiceInfo = {
    id: stripeId('in'),
    number: `KLANG-${String(invoices.size + 1).padStart(4, '0')}`,
    url: 'https://invoice.stripe.com/i/test',
    status: 'paid',
    total: amount,
    tax: 0,
    amountPaid: amount,
    credited: input.credited ?? 0,
    currency: 'eur',
    customer: input.customer,
    subscription: input.subscription ?? null,
    description: '1 × Klang Plus (at €4.99 / month)',
    createdAt: createdAt - 1000,
    paymentIntents: [paymentIntent],
    discount: null,
  };
  invoices.set(invoice.id, invoice);
  return { charge, invoice };
}

async function auditOf(staffId: string) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(eq(schema.staffAuditLogs.staffId, BigInt(staffId)))
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(20);
}

async function apiError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('It didn’t fail.');
}

async function ourId(providerSubscriptionId: string): Promise<bigint> {
  const [individual] = await db
    .select({ id: schema.subscriptions.id })
    .from(schema.subscriptions)
    .where(eq(schema.subscriptions.providerSubscriptionId, providerSubscriptionId))
    .limit(1);
  if (individual) return individual.id;
  const [ofServer] = await db
    .select({ id: schema.guildSubscriptions.id })
    .from(schema.guildSubscriptions)
    .where(eq(schema.guildSubscriptions.providerSubscriptionId, providerSubscriptionId))
    .limit(1);
  if (!ofServer) throw new Error('Not stored.');
  return ofServer.id;
}

describe('a payment with an invoice is refunded with a credit note', () => {
  it('the pass refunded in full: a credit note for what its invoice still has', async () => {
    const { charge, invoice } = paid({ customer: stripeId('cus'), amount: 24_900, credited: 900 });
    await refundPaymentInFull(charge.paymentIntent ?? '', 'No seats left.', 'overture-automatic');
    expect(refunds).toEqual([]);
    expect(creditNotes).toEqual([
      {
        invoiceId: invoice?.id,
        amount: 24_000,
        metadata: { klang: 'overture-automatic', comment: 'No seats left.' },
        idempotencyKey: `klang:refund-in-full:${charge.paymentIntent ?? ''}`,
      },
    ]);

    // Already credited in full: nothing more.
    const { charge: done } = paid({ customer: stripeId('cus'), amount: 24_900, credited: 24_900 });
    creditNotes = [];
    await refundPaymentInFull(done.paymentIntent ?? '', 'Again.', 'overture-automatic');
    expect(creditNotes).toEqual([]);
    expect(refunds).toEqual([]);
  });

  it('a duplicate keeps its reason in the credit note', async () => {
    const { charge } = paid({ customer: stripeId('cus'), amount: 24_900 });
    await refundPaymentInFull(
      charge.paymentIntent ?? '',
      'They already had one.',
      'overture-automatic',
      'duplicate',
    );
    expect(creditNotes[0]).toMatchObject({
      amount: 24_900,
      reason: 'duplicate',
      metadata: { reason: 'duplicate' },
    });
  });

  it('what can be refunded: what’s left of the charge, capped by its invoice', () => {
    const { charge, invoice } = paid({ customer: stripeId('cus'), refunded: 100, credited: 150 });
    expect(refundableOf(charge, invoice)).toBe(349);
    expect(refundableOf(charge, null)).toBe(399);
    expect(refundableOf({ ...charge, disputed: true }, invoice)).toBe(0);
    expect(refundableOf({ ...charge, status: 'failed' }, invoice)).toBe(0);
    expect(refundableOf(charge, invoice && { ...invoice, status: 'void' })).toBe(399);
  });

  it('the unused part: a credit note per invoice, before cancelling, and a retry doesn’t repeat it', async () => {
    const user = await createUser();
    const start = stripeTime() - 10 * DAY;
    const sub = subscribe(user, 'plus_month', { start });
    const id = sub['id'] as string;
    const first = stripeId('in');
    const upgrade = stripeId('in');
    paidPayments = [
      {
        invoiceId: first,
        paymentIntent: stripeId('pi'),
        amountPaid: 499,
        amountRefunded: 0,
        currency: 'eur',
        paidAt: start * 1000,
      },
      {
        invoiceId: upgrade,
        paymentIntent: stripeId('pi'),
        amountPaid: 300,
        amountRefunded: 0,
        currency: 'eur',
        paidAt: (start + 15 * DAY) * 1000,
      },
    ];
    // The second credit note fails: nothing is cancelled and it throws.
    const now = (start + 20 * DAY) * 1000;
    failingCreditNote = 2;
    await expect(
      cancelAndRefundRemainder(id, 'Server deleted.', 'server-deleted', now),
    ).rejects.toThrow('Stripe is down');
    expect(cancelled).toEqual([]);
    expect(creditNotes.map((n) => n.invoiceId)).toEqual([first]);

    // Trying again finishes it: the first invoice already has its credit note.
    await cancelAndRefundRemainder(id, 'Server deleted.', 'server-deleted', now);
    expect(creditNotes.map((n) => n.invoiceId)).toEqual([first, upgrade]);
    // 10 of 30 days unused of the renewal; of the upgrade, paid on day 15, 10 of 15.
    expect(creditNotes[0]?.amount).toBe(166);
    expect(creditNotes[1]?.amount).toBe(200);
    expect(creditNotes[1]).toMatchObject({
      reason: 'requested_by_customer',
      metadata: { klang: 'server-deleted', reason: 'requested_by_customer' },
      idempotencyKey: `klang:server-deleted:${upgrade}`,
    });
    expect(cancelled).toEqual([id]);
    expect(refunds).toEqual([]);
  });
});

describe('deleting a server with a paid tier', () => {
  let owner: User;
  beforeAll(async () => {
    owner = await createUser();
  }, 30_000);

  async function serverWithTier() {
    const guildId = await createServer(owner);
    const start = stripeTime() - 10 * DAY;
    const sub = subscribe(owner, 'tier1_month', { guildId, start });
    await deliver(stripeEvent('customer.subscription.created', sub));
    paidPayments = [
      {
        invoiceId: stripeId('in'),
        paymentIntent: stripeId('pi'),
        amountPaid: 499,
        amountRefunded: 0,
        currency: 'eur',
        paidAt: start * 1000,
      },
    ];
    return { guildId, id: sub['id'] as string };
  }

  async function guildExists(guildId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(guildId)))
      .limit(1);
    return row !== undefined;
  }

  it('if Stripe fails: 502 and the server stays, with its tier', async () => {
    const { guildId, id } = await serverWithTier();
    failNextCreditNote();
    const error = await apiError(deleteGuild(BigInt(guildId)));
    expect(error.status).toBe(502);
    expect(error.code).toBe(ErrorCode.BILLING_PROVIDER_ERROR);
    expect(error.details).toHaveProperty('provider');
    expect(await guildExists(guildId)).toBe(true);
    const [row] = await db
      .select({ status: schema.guildSubscriptions.status })
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.providerSubscriptionId, id))
      .limit(1);
    expect(row?.status).toBe('active');
    expect(cancelled).toEqual([]);

    // Trying again works: cancelled now, two thirds back, and the server gone.
    await deleteGuild(BigInt(guildId));
    expect(cancelled).toEqual([id]);
    expect(creditNotes).toHaveLength(1);
    expect(creditNotes[0]?.amount).toBeGreaterThanOrEqual(331);
    expect(creditNotes[0]?.amount).toBeLessThanOrEqual(333);
    expect(creditNotes[0]?.metadata['klang']).toBe('server-deleted');
    expect(await guildExists(guildId)).toBe(false);
  }, 30_000);

  it('a Polar tier (history): Polar isn’t called, and its row ends with the server', async () => {
    const guildId = await createServer(owner);
    const polarId = randomUUID();
    await db.insert(schema.guildSubscriptions).values({
      id: generate(),
      provider: 'polar',
      providerSubscriptionId: polarId,
      guildId: BigInt(guildId),
      subscriberUserId: BigInt(owner.id),
      tier: 1,
      status: 'active',
      amount: 499,
      currency: 'usd',
      recurringInterval: 'month',
      currentPeriodEnd: new Date(Date.now() + 20 * DAY * 1000),
    });
    await endGuildPaidTiers(BigInt(guildId));
    expect(cancelled).toEqual([]);
    expect(creditNotes).toEqual([]);
    const [row] = await db
      .select({ status: schema.guildSubscriptions.status })
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.providerSubscriptionId, polarId))
      .limit(1);
    expect(row?.status).toBe('expired');
  }, 30_000);
});

describe('the staff panel on Stripe', () => {
  let staff: User;
  let ana: User;
  let customer: string;
  beforeAll(async () => {
    [staff, ana] = await Promise.all([createUser(), createUser()]);
    customer = stripeId('cus');
    await db
      .insert(schema.billingCustomers)
      .values({ userId: BigInt(ana.id), stripeCustomerId: customer });
  }, 30_000);

  it('refunds part of a payment, then the rest, but never more than what’s left', async () => {
    const { charge, invoice } = paid({ customer, amount: 999 });
    const comment = 'Charged twice, they asked by email.';
    await refundCharge(
      charge.id,
      { amount: 300, reason: 'requested_by_customer', comment },
      BigInt(staff.id),
    );
    expect(creditNotes).toEqual([
      {
        invoiceId: invoice?.id,
        amount: 300,
        reason: 'requested_by_customer',
        metadata: { klang: 'staff', comment, reason: 'requested_by_customer' },
        idempotencyKey: `klang:staff:${charge.id}:0:300`,
      },
    ]);
    const [logged] = await auditOf(staff.id);
    expect(logged).toMatchObject({ action: 'order_refund', reason: comment });
    expect(logged?.targetId?.toString()).toBe(ana.id);
    expect(logged?.details).toMatchObject({
      payment: charge.id,
      invoice: invoice?.id,
      via: 'credit_note',
      amount: 300,
      currency: 'eur',
    });

    // What Stripe would say now.
    charges.set(charge.id, { ...charge, amountRefunded: 300 });
    if (invoice) invoices.set(invoice.id, { ...invoice, credited: 300 });
    const tooMuch = await apiError(
      refundCharge(charge.id, { amount: 700, reason: 'duplicate', comment }, BigInt(staff.id)),
    );
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.details).toEqual({ amount: 'At most 699 cents can be refunded.' });
    expect(creditNotes).toHaveLength(1);

    await refundCharge(charge.id, { amount: 699, reason: 'duplicate', comment }, BigInt(staff.id));
    expect(creditNotes[1]).toMatchObject({ amount: 699, reason: 'duplicate' });
    expect(refunds).toEqual([]);
  });

  it('a payment without an invoice gets a plain refund; one Stripe doesn’t have, 404', async () => {
    const { charge } = paid({ customer, amount: 2000, invoice: false });
    await refundCharge(
      charge.id,
      { amount: 2000, reason: 'fraudulent', comment: 'Stolen card.' },
      BigInt(staff.id),
    );
    expect(creditNotes).toEqual([]);
    expect(refunds).toEqual([
      {
        paymentIntent: charge.paymentIntent,
        amount: 2000,
        reason: 'fraudulent',
        metadata: { klang: 'staff', comment: 'Stolen card.', reason: 'fraudulent' },
        idempotencyKey: `klang:staff:${charge.id}:0:2000`,
      },
    ]);
    const missing = await apiError(
      refundCharge(
        stripeId('ch'),
        { amount: 1, reason: 'duplicate', comment: 'Nope' },
        BigInt(staff.id),
      ),
    );
    expect(missing.status).toBe(404);
    expect(missing.code).toBe(ErrorCode.UNKNOWN_ORDER);
  });

  it('Stripe not answering is a 502 with a provider-neutral detail; rejecting, a 409', async () => {
    const { charge } = paid({ customer, amount: 500 });
    failNextCreditNote();
    const down = await apiError(
      refundCharge(
        charge.id,
        { amount: 100, reason: 'duplicate', comment: 'Down' },
        BigInt(staff.id),
      ),
    );
    expect(down.status).toBe(502);
    expect(down.details).toEqual({
      provider: 'The payment provider isn’t responding. Try again in a moment.',
    });
    restore();
    restore = replaceStripeApiForTests({
      retrieveCharge: (id) => Promise.resolve(charges.get(id) ?? null),
      invoiceOfPayment: () => Promise.resolve(null),
      refund: () =>
        Promise.reject(Object.assign(new Error('Charge already refunded.'), { statusCode: 400 })),
    });
    const rejected = await apiError(
      refundCharge(
        charge.id,
        { amount: 100, reason: 'duplicate', comment: 'No' },
        BigInt(staff.id),
      ),
    );
    expect(rejected.status).toBe(409);
    expect(rejected.details).toEqual({ provider: 'Charge already refunded.' });
  });

  it('lists a person’s payments with their invoice, tax, refunds and subscription, by cursor', async () => {
    const bea = await createUser();
    const beaCustomer = stripeId('cus');
    await db
      .insert(schema.billingCustomers)
      .values({ userId: BigInt(bea.id), stripeCustomerId: beaCustomer });
    const sub = subscribe(bea, 'plus_month');
    await deliver(stripeEvent('customer.subscription.created', sub));
    const base = Date.now() - 60 * DAY * 1000;
    const made = Array.from({ length: 27 }, (_, i) =>
      paid({
        customer: beaCustomer,
        subscription: sub['id'] as string,
        createdAt: base + i * DAY * 1000,
      }),
    );
    const newest = made[26];
    if (newest) {
      charges.set(newest.charge.id, {
        ...newest.charge,
        amountRefunded: 100,
        refunds: [
          {
            id: stripeId('re'),
            amount: 100,
            currency: 'eur',
            reason: 'requested_by_customer',
            status: 'succeeded',
            createdAt: Date.now(),
          },
        ],
      });
    }
    const loose = paid({
      customer: beaCustomer,
      amount: 1500,
      invoice: false,
      createdAt: base - DAY * 1000,
    });

    const first = await userPayments(BigInt(bea.id), undefined);
    expect(first.items).toHaveLength(25);
    expect(first.next).toBe(first.items.at(-1)?.id);
    const [top] = first.items;
    expect(top).toMatchObject({
      id: newest?.charge.id,
      status: 'partially_refunded',
      total: 499,
      tax: 0,
      refunded: 100,
      refundable: 399,
      currency: 'eur',
      description: '1 × Klang Plus (at €4.99 / month)',
      invoice: { id: newest?.invoice?.id, url: 'https://invoice.stripe.com/i/test' },
      providerSubscriptionId: sub['id'],
      subscriptionId: (await ourId(sub['id'] as string)).toString(),
    });
    expect(top?.refunds[0]).toMatchObject({ amount: 100, reason: 'requested_by_customer' });

    const second = await userPayments(BigInt(bea.id), first.next ?? undefined);
    expect(second.next).toBeNull();
    expect(second.items).toHaveLength(3);
    const last = second.items.at(-1);
    expect(last).toMatchObject({ id: loose.charge.id, invoice: null, tax: null, refundable: 1500 });

    // Someone who never paid through Stripe: nothing, without asking it.
    expect(await userPayments(BigInt(staff.id), undefined)).toEqual({ items: [], next: null });

    // The subscription's page: its invoices and the charges that paid them.
    const ofSub = await subscriptionPayments(await ourId(sub['id'] as string), undefined);
    expect(ofSub.items).toHaveLength(25);
    expect(ofSub.items.every((p) => p.providerSubscriptionId === sub['id'])).toBe(true);
    expect(ofSub.next).not.toBeNull();
    const rest = await subscriptionPayments(
      await ourId(sub['id'] as string),
      ofSub.next ?? undefined,
    );
    expect(rest.items).toHaveLength(2);
    expect(rest.next).toBeNull();
  });

  it('revokes now and cancels at the end, applied at once; the history reads Stripe’s events', async () => {
    const sub = subscribe(ana, 'plus_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    const ours = await ourId(id);

    await cancelSubscriptionAtPeriodEnd(ours, BigInt(staff.id), 'They asked by email.');
    const afterCancel = await subscriptionDetails(ours);
    expect(afterCancel).toMatchObject({
      provider: 'stripe',
      status: 'canceled',
      cancelAtPeriodEnd: true,
    });

    await deliver(stripeEvent('customer.subscription.updated', subscriptions.get(id) ?? {}));
    await revokeNow(ours, BigInt(staff.id), 'Fraud: stolen card.');
    expect(cancelled).toEqual([id]);
    expect(creditNotes).toEqual([]);
    expect(refunds).toEqual([]);
    const afterRevoke = await subscriptionDetails(ours);
    expect(afterRevoke.status).toBe('expired');
    expect(afterRevoke.hasBenefits).toBe(false);

    const actions = (await auditOf(staff.id)).map((l) => l.action);
    expect(actions.slice(0, 2)).toEqual(['subscription_revoke', 'subscription_cancel']);

    // Revoking again: nothing to cancel, said in the log.
    await revokeNow(ours, BigInt(staff.id), 'Again.');
    expect((await auditOf(staff.id))[0]?.details).toMatchObject({ alreadyEnded: true });

    const [updated, created] = afterRevoke.history;
    expect(created).toMatchObject({
      provider: 'stripe',
      type: 'customer.subscription.created',
      status: 'active',
      cancelAtPeriodEnd: false,
    });
    expect(created?.currentPeriodEnd).not.toBeNull();
    expect(updated).toMatchObject({
      type: 'customer.subscription.updated',
      cancelAtPeriodEnd: true,
    });
  });

  it('cancelling at the end one with a change scheduled releases its schedule first', async () => {
    const sub = subscribe(ana, 'plus_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    // A change at renewal (U3): Stripe rejects cancel_at_period_end while the schedule is on.
    const schedule = stripeId('sub_sched');
    subscriptions.set(id, { ...subscriptions.get(id), schedule });
    const ours = await ourId(id);

    await cancelSubscriptionAtPeriodEnd(ours, BigInt(staff.id), 'They asked by email.');
    expect(managed).toEqual([`release ${schedule}`, `update ${id}`]);
    expect(await subscriptionDetails(ours)).toMatchObject({
      status: 'canceled',
      cancelAtPeriodEnd: true,
    });

    // Already set to end: nothing more is asked of Stripe.
    managed = [];
    await cancelSubscriptionAtPeriodEnd(ours, BigInt(staff.id), 'Again.');
    expect(managed).toEqual([]);
  });

  it('an invoice event says its total and what credit notes took off it', async () => {
    const sub = subscribe(ana, 'plus_month');
    const id = sub['id'] as string;
    await deliver(stripeEvent('customer.subscription.created', sub));
    await deliver(
      stripeEvent(
        'invoice.paid',
        stripeInvoice({
          customer: `cus_refunds_${ana.id}`,
          subscription: id,
          total: 499,
          currency: 'eur',
          extra: { post_payment_credit_notes_amount: 120 },
        }),
      ),
    );
    const details = await subscriptionDetails(await ourId(id));
    expect(details.history[0]).toMatchObject({
      type: 'invoice.paid',
      status: 'paid',
      amount: 499,
      refunded: 120,
      currency: 'eur',
    });
  });

  it('a Polar subscription is history: shown, never acted on, and its history read as Polar’s', async () => {
    const polarId = randomUUID();
    const rowId = generate();
    await db.insert(schema.subscriptions).values({
      id: rowId,
      provider: 'polar',
      providerSubscriptionId: polarId,
      providerCustomerId: randomUUID(),
      userId: BigInt(ana.id),
      plan: 'plus',
      status: 'canceled',
      amount: 499,
      currency: 'usd',
      recurringInterval: 'month',
      currentPeriodEnd: new Date(Date.now() + 5 * DAY * 1000),
      cancelAtPeriodEnd: true,
    });
    const eventId = `msg_${randomUUID()}`;
    await db.insert(schema.processedWebhooks).values({
      eventId,
      provider: 'polar',
      type: 'subscription.canceled',
      payload: {
        type: 'subscription.canceled',
        data: { id: polarId, status: 'active', cancel_at_period_end: true, currency: 'usd' },
      },
      processedAt: new Date(),
    });
    try {
      const before = await auditOf(staff.id);
      for (const act of [cancelSubscriptionAtPeriodEnd, revokeNow]) {
        const refused = await apiError(act(rowId, BigInt(staff.id), 'Should not happen'));
        expect(refused.status).toBe(409);
        expect(refused.details).toHaveProperty('polarHistory');
      }
      expect(await auditOf(staff.id)).toEqual(before);
      expect(cancelled).toEqual([]);
      expect(await subscriptionPayments(rowId, undefined)).toEqual({ items: [], next: null });

      const details = await subscriptionDetails(rowId);
      expect(details).toMatchObject({ provider: 'polar', providerSubscriptionId: polarId });
      expect(details.history).toEqual([
        expect.objectContaining({
          eventId,
          provider: 'polar',
          status: 'active',
          cancelAtPeriodEnd: true,
          currency: 'usd',
        }),
      ]);
      // Untouched.
      const [row] = await db
        .select({ status: schema.subscriptions.status, updatedAt: schema.subscriptions.updatedAt })
        .from(schema.subscriptions)
        .where(and(eq(schema.subscriptions.id, rowId), eq(schema.subscriptions.provider, 'polar')))
        .limit(1);
      expect(row?.status).toBe('canceled');
    } finally {
      await db
        .delete(schema.processedWebhooks)
        .where(eq(schema.processedWebhooks.eventId, eventId));
      await db.delete(schema.subscriptions).where(eq(schema.subscriptions.id, rowId));
    }
  });
});
