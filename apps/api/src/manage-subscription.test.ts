import { eq, schema } from '@klang/db';
import { ErrorCode, generate, type Billing } from '@klang/shared';
import { stripePrice, stripeSubscription, stripeTime } from '@klang/shared/stripe-testing';
import Stripe from 'stripe';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { ApiError } from './errors.js';
import {
  cancelRenewal,
  changeTerm,
  previewChange,
  resumeRenewal,
  undoPendingChange,
} from './manage-subscription.js';
import { replaceStripeApiForTests } from './stripe-api.js';
import { RESUME_CHANGE_KEY, replaceStripeManagementForTests } from './stripe-manage.js';
import { applyStripeSubscription } from './stripe-webhooks.js';

/**
 * Managing a subscription with Stripe (Klang 0.0.29, docs/06, "Cambiar de plan"): every row of
 * the table, run in this process with a fake Stripe that behaves like the real one where it
 * matters (a scheduled subscription can't be cancelled or changed directly; a schedule's second
 * phase is the change at renewal; a declined charge leaves everything as it was). What the
 * real Stripe does with the same calls: manage-subscription-live.test.ts.
 *
 * Needs the infrastructure and the API running (`pnpm dev`): the users are created through it.
 * A few go through the running API too, for the refusals that don't reach Stripe.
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
      username: `m${suffix}`,
      displayName: 'Manage',
      email: `m${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

async function createServer(owner: User): Promise<string> {
  const response = await as(owner)('POST', '/api/v1/guilds', { name: 'Managed with Stripe' });
  return (response.body as { id: string }).id;
}

// --- The fake Stripe ---

const AMOUNTS: Record<string, number> = {
  plus_month: 499,
  plus_year: 4990,
  pro_month: 999,
  pro_year: 9990,
  tier1_month: 499,
  tier1_year: 4990,
  tier2_month: 1199,
  tier2_year: 11990,
};

function price(lookupKey: string): Record<string, unknown> {
  return stripePrice({
    lookupKey,
    id: `price_${lookupKey}`,
    unitAmount: AMOUNTS[lookupKey] ?? 0,
    currency: 'eur',
    interval: lookupKey.endsWith('year') ? 'year' : 'month',
    extra: { currency_options: { usd: { unit_amount: AMOUNTS[lookupKey] ?? 0 } } },
  });
}

const lookupKeyOfId = (id: string) => id.replace(/^price_/, '');

type Sub = Record<string, unknown> & { id: string };
interface Phase {
  start_date: number;
  end_date: number;
  currency: string;
  automatic_tax: { enabled: boolean };
  metadata: Record<string, string>;
  items: { price: Record<string, unknown>; quantity: number }[];
}
interface Schedule {
  id: string;
  subscription: string;
  current_phase: { start_date: number; end_date: number };
  phases: Phase[];
}

const subscriptions = new Map<string, Sub>();
const schedules = new Map<string, Schedule>();
let calls: { name: string; id: string; params?: unknown }[] = [];
/** The next charge Stripe tries is declined. */
let declineNext = false;
/** Stripe answers with a 500. */
let stripeDown = false;

function subOf(id: string): Sub {
  const s = subscriptions.get(id);
  if (!s) throw new Error(`The fake Stripe doesn't have ${id}.`);
  return s;
}

function itemOf(s: Sub) {
  const item = (s['items'] as { data: Record<string, unknown>[] }).data[0];
  if (!item) throw new Error('no item');
  return item;
}

/** As the real one reads it: the schedule expanded with its phases' prices. */
function expanded(s: Sub): Sub {
  const scheduleId = s['schedule'] as string | null;
  const schedule = scheduleId ? schedules.get(scheduleId) : undefined;
  return structuredClone({ ...s, schedule: schedule ?? null });
}

function scheduledError(): Stripe.errors.StripeInvalidRequestError {
  return new Stripe.errors.StripeInvalidRequestError({
    type: 'invalid_request_error',
    message: 'The subscription is managed by the subscription schedule; update the schedule.',
    statusCode: 400,
  });
}

function down(): void {
  if (stripeDown) {
    throw new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'down', statusCode: 500 });
  }
}

let restore: (() => void)[] = [];

beforeEach(() => {
  calls = [];
  declineNext = false;
  stripeDown = false;
  const retrieve = (id: string) => {
    down();
    const s = subscriptions.get(id);
    return Promise.resolve(s ? expanded(s) : null);
  };
  restore = [
    // The webhooks' re-read, used after a schedule changes (`syncStripeSubscription`).
    replaceStripeApiForTests({ retrieveSubscription: retrieve }),
    replaceStripeManagementForTests({
      priceIdOf: (lookupKey) => Promise.resolve(`price_${lookupKey}`),
      retrieveSubscription: retrieve,
      updateSubscription: (id, params) => {
        down();
        calls.push({ name: 'updateSubscription', id, params });
        const s = subscriptions.get(id);
        if (!s) throw new Error('no such subscription');
        // Stripe: a subscription with a schedule is changed through the schedule.
        if (s['schedule'] && (params.items || params.cancel_at_period_end !== undefined)) {
          throw scheduledError();
        }
        const next: Sub = structuredClone(s);
        if (params.items?.[0]?.price) {
          if (declineNext) {
            declineNext = false;
            throw new Stripe.errors.StripeCardError({
              type: 'card_error',
              code: 'card_declined',
              message: 'Your card was declined.',
              statusCode: 402,
            });
          }
          const item = itemOf(next);
          const before = lookupKeyOfId((item['price'] as { id: string }).id);
          const after = lookupKeyOfId(params.items[0].price);
          item['price'] = price(after);
          // A different interval starts the period again today, if asked to (as Stripe:
          // `billing_cycle_anchor.type: now`).
          if (
            params.billing_cycle_anchor?.type === 'now' &&
            before.split('_')[1] !== after.split('_')[1]
          ) {
            item['current_period_start'] = stripeTime();
            item['current_period_end'] = stripeTime() + (after.endsWith('year') ? 365 : 30) * DAY;
          }
        }
        if (params.cancel_at_period_end !== undefined) {
          next['cancel_at_period_end'] = params.cancel_at_period_end;
        }
        if (params.metadata) {
          // An empty value deletes the key, as in Stripe.
          const merged = { ...(next['metadata'] as Record<string, string>), ...params.metadata };
          next['metadata'] = Object.fromEntries(
            Object.entries(merged).filter(([, value]) => value !== '' && value !== null),
          );
        }
        subscriptions.set(id, next);
        return Promise.resolve(expanded(next));
      },
      createSchedule: (subscriptionId) => {
        calls.push({ name: 'createSchedule', id: subscriptionId });
        const s = subscriptions.get(subscriptionId);
        if (!s) throw new Error('no such subscription');
        if (s['schedule']) throw new Error('already has a schedule');
        const item = itemOf(s);
        const start = item['current_period_start'] as number;
        const end = item['current_period_end'] as number;
        const schedule: Schedule = {
          id: `sub_sched_${generate().toString()}`,
          subscription: subscriptionId,
          current_phase: { start_date: start, end_date: end },
          phases: [
            {
              start_date: start,
              end_date: end,
              currency: s['currency'] as string,
              automatic_tax: { enabled: true },
              metadata: {},
              items: [{ price: item['price'] as Record<string, unknown>, quantity: 1 }],
            },
          ],
        };
        schedules.set(schedule.id, schedule);
        subscriptions.set(subscriptionId, { ...s, schedule: schedule.id });
        return Promise.resolve(structuredClone(schedule));
      },
      updateSchedule: (id, params) => {
        calls.push({ name: 'updateSchedule', id, params });
        const schedule = schedules.get(id);
        if (!schedule) throw new Error('no such schedule');
        let start = 0;
        schedule.phases = (params.phases ?? []).map((phase) => {
          const from = typeof phase.start_date === 'number' ? phase.start_date : start;
          const to =
            typeof phase.end_date === 'number'
              ? phase.end_date
              : from + (phase.duration?.interval === 'year' ? 365 : 30) * DAY;
          start = to;
          return {
            start_date: from,
            end_date: to,
            currency: phase.currency ?? '',
            automatic_tax: { enabled: phase.automatic_tax?.enabled ?? false },
            metadata: (phase.metadata ?? {}) as Record<string, string>,
            items: phase.items.map((i) => ({
              price: price(lookupKeyOfId(i.price ?? '')),
              quantity: i.quantity ?? 1,
            })),
          };
        });
        return Promise.resolve();
      },
      // What a discounted subscription's upgrade would invoice (0.0.30): not the list prices'.
      previewInvoice: (params) => {
        down();
        calls.push({ name: 'previewInvoice', id: params.subscription ?? '', params });
        return Promise.resolve({ amountDue: 207, currency: 'usd' });
      },
      releaseSchedule: (id) => {
        calls.push({ name: 'releaseSchedule', id });
        const schedule = schedules.get(id);
        if (!schedule) throw new Error('no such schedule');
        schedules.delete(id);
        const s = subscriptions.get(schedule.subscription);
        if (s) subscriptions.set(s.id, { ...s, schedule: null });
        return Promise.resolve();
      },
    }),
  ];
});
afterEach(() => {
  for (const undo of restore) undo();
});

/** A Stripe subscription in the fake, and our copy of it, as a webhook would leave it. */
async function subscribe(
  user: User,
  lookupKey: string,
  options: { guildId?: string; status?: string; cancelAtPeriodEnd?: boolean } = {},
): Promise<string> {
  const subscription = stripeSubscription({
    customer: `cus_test_${user.id}`,
    price: price(lookupKey),
    status: options.status ?? 'active',
    cancelAtPeriodEnd: options.cancelAtPeriodEnd ?? false,
    currentPeriodStart: stripeTime() - 10 * DAY,
    currentPeriodEnd: stripeTime() - 10 * DAY + (lookupKey.endsWith('year') ? 365 : 30) * DAY,
    metadata: {
      userId: user.id,
      product: lookupKey.split('_')[0] ?? '',
      ...(options.guildId ? { guildId: options.guildId } : {}),
    },
    extra: { currency: 'usd' },
  }) as Sub;
  subscriptions.set(subscription.id, subscription);
  await applyStripeSubscription(expanded(subscription), new Date());
  return subscription.id;
}

const mine = (b: Billing) => b.subscription;
const serverOf = (b: Billing, guildId: string) => b.servers.find((s) => s.guildId === guildId);
const names = () => calls.map((c) => c.name);

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('It was allowed.');
}
const reasonOf = (e: ApiError) => (e.details as { reason?: string } | undefined)?.reason;

describe('managing a Stripe subscription', () => {
  it('Plus → Pro: now, the difference charged, Pro at once', async () => {
    const user = await createUser();
    const id = await subscribe(user, 'plus_month');
    const billing = await changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' });
    expect(mine(billing)?.plan).toBe('pro');
    expect(names()).toEqual(['updateSubscription']);
    const params = calls[0]?.params as Stripe.SubscriptionUpdateParams;
    expect(params.items?.[0]?.price).toBe('price_pro_month');
    expect(params.proration_behavior).toBe('always_invoice');
    expect(params.payment_behavior).toBe('error_if_incomplete');
    expect(params.billing_cycle_anchor).toBeUndefined();
    expect(params.items?.[0]?.id).toBe(itemOf(subOf(id))['id']);
    // The renewal doesn't move.
    const [row] = await db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.providerSubscriptionId, id))
      .limit(1);
    expect(row?.currentPeriodEnd?.getTime()).toBe(
      (itemOf(subOf(id))['current_period_end'] as number) * 1000,
    );
    expect(row?.amount).toBe(999);
    expect(row?.currency).toBe('usd');
  });

  it('the preview of a change now is Stripe’s; at renewal, nothing now, without asking (0.0.30)', async () => {
    const user = await createUser();
    const id = await subscribe(user, 'plus_month');
    const userId = BigInt(user.id);
    expect(await previewChange(userId, null, { product: 'pro', interval: 'month' })).toEqual({
      amount: 207,
      currency: 'usd',
    });
    expect(names()).toEqual(['previewInvoice']);
    const params = calls[0]?.params as Stripe.InvoiceCreatePreviewParams;
    expect(params.subscription).toBe(id);
    expect(params.subscription_details?.items?.[0]?.price).toBe('price_pro_month');
    // Previewing changes nothing.
    expect(subOf(id)['schedule']).toBeNull();

    calls.length = 0;
    const pro = await createUser();
    await subscribe(pro, 'pro_month');
    expect(
      await previewChange(BigInt(pro.id), null, { product: 'plus', interval: 'month' }),
    ).toEqual({ amount: 0, currency: 'usd' });
    expect(calls).toEqual([]);
    const refused = await refusal(
      previewChange(BigInt(pro.id), null, { product: 'tier1', interval: 'month' }),
    );
    expect(reasonOf(refused)).toBe('otherFamily');
  });

  it('Pro → Plus: at renewal, with a schedule; undone; scheduled again and replaced', async () => {
    const user = await createUser();
    const id = await subscribe(user, 'pro_month');
    const end = itemOf(subOf(id))['current_period_end'] as number;

    const scheduled = await changeTerm(BigInt(user.id), null, {
      product: 'plus',
      interval: 'month',
    });
    // Pro until then.
    expect(mine(scheduled)?.plan).toBe('pro');
    expect(mine(scheduled)?.pendingChange).toEqual({
      product: 'plus',
      interval: 'month',
      since: new Date(end * 1000).toISOString(),
    });
    expect(names()).toEqual(['createSchedule', 'updateSchedule']);
    const params = calls[1]?.params as Stripe.SubscriptionScheduleUpdateParams;
    expect(params.end_behavior).toBe('release');
    expect(params.phases?.[0]?.end_date).toBe(end);
    expect(params.phases?.[0]?.items[0]?.price).toBe('price_pro_month');
    expect(params.phases?.[1]?.items[0]?.price).toBe('price_plus_month');
    expect(params.phases?.[1]?.currency).toBe('usd');

    // Undone: the schedule goes.
    calls = [];
    const undone = await undoPendingChange(BigInt(user.id), null);
    expect(mine(undone)?.pendingChange).toBeNull();
    expect(names()).toEqual(['releaseSchedule']);
    expect(subscriptions.get(id)?.['schedule']).toBeNull();

    // Scheduled again, then replaced by another: the same schedule, rewritten.
    await changeTerm(BigInt(user.id), null, { product: 'plus', interval: 'month' });
    calls = [];
    const replaced = await changeTerm(BigInt(user.id), null, { product: 'plus', interval: 'year' });
    expect(mine(replaced)?.pendingChange?.product).toBe('plus');
    expect(mine(replaced)?.pendingChange?.interval).toBe('year');
    expect(names()).toEqual(['updateSchedule']);

    // Choosing what one has, with something scheduled: it's undone ("I'll stay with Pro").
    calls = [];
    const stay = await changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' });
    expect(mine(stay)?.pendingChange).toBeNull();
    expect(names()).toEqual(['releaseSchedule']);
    // With nothing scheduled, nothing is asked of Stripe.
    calls = [];
    await changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' });
    await undoPendingChange(BigInt(user.id), null);
    expect(names()).toEqual([]);
  });

  it('monthly → yearly: now, the year starting today, and it drops what was scheduled', async () => {
    const user = await createUser();
    await subscribe(user, 'pro_year');
    // Yearly → monthly: at renewal.
    const later = await changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' });
    expect(mine(later)?.pendingChange?.interval).toBe('month');

    const other = await createUser();
    const monthly = await subscribe(other, 'plus_month');
    // Plus monthly can't have a change scheduled from Klang (monthly → yearly is now), so a
    // schedule is put in the fake directly: one an upgrade must drop.
    const s = subOf(monthly);
    const schedule = {
      id: 'sub_sched_manual',
      subscription: monthly,
      current_phase: { start_date: 0, end_date: 1 },
      phases: [],
    };
    schedules.set(schedule.id, schedule);
    subscriptions.set(monthly, { ...s, schedule: schedule.id });

    calls = [];
    const yearly = await changeTerm(BigInt(other.id), null, { product: 'plus', interval: 'year' });
    expect(names()).toEqual(['releaseSchedule', 'updateSubscription']);
    expect(mine(yearly)?.plan).toBe('plus');
    expect(mine(yearly)?.recurringInterval).toBe('year');
    expect(mine(yearly)?.pendingChange).toBeNull();
    const renews = Date.parse(mine(yearly)?.currentPeriodEnd ?? '');
    expect(renews).toBeGreaterThan(Date.now() + 360 * DAY * 1000);
  });

  it('Plus yearly → Pro monthly, a plan into a tier: refused without asking Stripe', async () => {
    const user = await createUser();
    await subscribe(user, 'plus_year');
    const shorten = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' }),
    );
    expect(shorten.code).toBe(ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED);
    expect(reasonOf(shorten)).toBe('upgradeAndShorten');
    const family = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'tier1', interval: 'year' }),
    );
    expect(reasonOf(family)).toBe('otherFamily');
    expect(names()).toEqual([]);
  });

  it('cancel: release the schedule, remember the change; resume: it comes back', async () => {
    const user = await createUser();
    const id = await subscribe(user, 'pro_month');
    await changeTerm(BigInt(user.id), null, { product: 'plus', interval: 'month' });

    calls = [];
    const cancelled = await cancelRenewal(BigInt(user.id), null);
    expect(names()).toEqual(['releaseSchedule', 'updateSubscription']);
    expect(mine(cancelled)?.status).toBe('canceled');
    expect(mine(cancelled)?.cancelAtPeriodEnd).toBe(true);
    // What was scheduled isn't shown: it won't happen.
    expect(mine(cancelled)?.pendingChange).toBeNull();
    expect((subscriptions.get(id)?.['metadata'] as Record<string, string>)[RESUME_CHANGE_KEY]).toBe(
      'plus_month',
    );
    // Pro until the end.
    expect(mine(cancelled)?.plan).toBe('pro');

    // Changing while cancelled: resume first.
    const whileCancelled = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'plus', interval: 'month' }),
    );
    expect(reasonOf(whileCancelled)).toBe('canceled');
    // Cancelling again does nothing.
    calls = [];
    await cancelRenewal(BigInt(user.id), null);
    expect(names()).toEqual([]);

    const resumed = await resumeRenewal(BigInt(user.id), null);
    expect(names()).toEqual(['updateSubscription', 'createSchedule', 'updateSchedule']);
    expect(mine(resumed)?.status).toBe('active');
    expect(mine(resumed)?.pendingChange?.product).toBe('plus');
    expect(
      (subscriptions.get(id)?.['metadata'] as Record<string, string>)[RESUME_CHANGE_KEY],
    ).toBeUndefined();

    // Cancelled and resumed without anything scheduled: only the flag.
    await undoPendingChange(BigInt(user.id), null);
    calls = [];
    await cancelRenewal(BigInt(user.id), null);
    const plain = await resumeRenewal(BigInt(user.id), null);
    expect(names()).toEqual(['updateSubscription', 'updateSubscription']);
    expect(mine(plain)?.pendingChange).toBeNull();
    expect(mine(plain)?.status).toBe('active');
  });

  it('unpaid: no changes (pay first), but it can be cancelled', async () => {
    const user = await createUser();
    await subscribe(user, 'plus_month', { status: 'past_due' });
    const unpaid = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' }),
    );
    expect(reasonOf(unpaid)).toBe('unpaid');
    expect(names()).toEqual([]);
    const cancelled = await cancelRenewal(BigInt(user.id), null);
    expect(mine(cancelled)?.cancelAtPeriodEnd).toBe(true);
  });

  it('a declined upgrade changes nothing: 409 paymentFailed, still Plus', async () => {
    const user = await createUser();
    await subscribe(user, 'plus_month');
    declineNext = true;
    const declined = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' }),
    );
    expect(declined.status).toBe(409);
    expect(reasonOf(declined)).toBe('paymentFailed');
    const [row] = await db
      .select({ plan: schema.subscriptions.plan })
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, BigInt(user.id)))
      .limit(1);
    expect(row?.plan).toBe('plus');
  });

  it('Stripe down: 502, nothing changed', async () => {
    const user = await createUser();
    await subscribe(user, 'plus_month');
    stripeDown = true;
    const failed = await refusal(cancelRenewal(BigInt(user.id), null));
    expect(failed.code).toBe(ErrorCode.BILLING_PROVIDER_ERROR);
    expect(failed.status).toBe(502);
  });

  it('upgrading with a `purchases` limit: 3009 before Stripe', async () => {
    const user = await createUser();
    await subscribe(user, 'plus_month');
    const limited = {
      limits: [
        {
          kind: 'purchases' as const,
          until: new Date(Date.now() + DAY * 1000).toISOString(),
          decision: '1',
        },
      ],
    };
    const blocked = await refusal(
      changeTerm(BigInt(user.id), null, { product: 'pro', interval: 'month' }, limited),
    );
    expect(blocked.code).toBe(ErrorCode.FEATURE_LIMITED);
    expect(names()).toEqual([]);
  });

  it('a server’s tier: Tier 1 → Tier 2 now, Tier 2 → Tier 1 at renewal, the server’s tier follows', async () => {
    const user = await createUser();
    const guildId = await createServer(user);
    await subscribe(user, 'tier1_month', { guildId });
    const tierOf = async () =>
      (
        await db
          .select({ tier: schema.guilds.tier })
          .from(schema.guilds)
          .where(eq(schema.guilds.id, BigInt(guildId)))
          .limit(1)
      )[0]?.tier;
    expect(await tierOf()).toBe(1);

    const up = await changeTerm(BigInt(user.id), BigInt(guildId), {
      product: 'tier2',
      interval: 'month',
    });
    expect(serverOf(up, guildId)?.tier).toBe(2);
    expect(await tierOf()).toBe(2);

    const down = await changeTerm(BigInt(user.id), BigInt(guildId), {
      product: 'tier1',
      interval: 'month',
    });
    expect(serverOf(down, guildId)?.tier).toBe(2);
    expect(serverOf(down, guildId)?.pendingChange?.product).toBe('tier1');
    expect(await tierOf()).toBe(2);

    // A tier doesn't turn into a plan.
    const family = await refusal(
      changeTerm(BigInt(user.id), BigInt(guildId), { product: 'pro', interval: 'month' }),
    );
    expect(reasonOf(family)).toBe('otherFamily');

    // Cancelled and resumed, for the server.
    const cancelled = await cancelRenewal(BigInt(user.id), BigInt(guildId));
    expect(serverOf(cancelled, guildId)?.cancelAtPeriodEnd).toBe(true);
    expect(serverOf(cancelled, guildId)?.pendingChange).toBeNull();
    const resumed = await resumeRenewal(BigInt(user.id), BigInt(guildId));
    expect(serverOf(resumed, guildId)?.cancelAtPeriodEnd).toBe(false);
    expect(serverOf(resumed, guildId)?.pendingChange?.product).toBe('tier1');
  });
});

describe('through the API: what is refused without reaching Stripe', () => {
  let ana: User;
  beforeAll(async () => {
    ana = await createUser();
  }, 30_000);

  it('a Polar subscription is read-only history: 409 previousProvider for every action', async () => {
    const user = await createUser();
    // As 0.0.28 left them: provider `polar`.
    await db.insert(schema.subscriptions).values({
      id: generate(),
      userId: BigInt(user.id),
      provider: 'polar',
      providerSubscriptionId: `polar_${generate().toString()}`,
      providerCustomerId: 'polar_customer',
      plan: 'plus',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 20 * DAY * 1000),
      currency: 'usd',
      amount: 499,
    });
    const byUser = as(user);
    for (const [method, path] of [
      ['PUT', '/api/v1/billing/subscription'],
      ['POST', '/api/v1/billing/subscription/cancel'],
      ['POST', '/api/v1/billing/subscription/resume'],
      ['DELETE', '/api/v1/billing/subscription/pending-change'],
      ['GET', '/api/v1/billing/subscription/preview?product=pro&interval=month'],
    ] as const) {
      const r = await byUser(
        method,
        path,
        method === 'PUT' ? { product: 'pro', interval: 'month' } : undefined,
      );
      expect(r.status).toBe(409);
      expect(r.body?.['code']).toBe(ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED);
      expect((r.body?.['details'] as { reason?: string }).reason).toBe('previousProvider');
    }
  }, 30_000);

  it('cancelled, unpaid or upgrading and shortening: 409 with the reason', async () => {
    const byAna = as(ana);
    const id = await subscribe(ana, 'plus_year');
    const shorten = await byAna('PUT', '/api/v1/billing/subscription', {
      product: 'pro',
      interval: 'month',
    });
    expect(shorten.status).toBe(409);
    expect((shorten.body?.['details'] as { reason?: string }).reason).toBe('upgradeAndShorten');

    const s = subOf(id);
    await applyStripeSubscription(expanded({ ...s, cancel_at_period_end: true }), new Date());
    const cancelled = await byAna('PUT', '/api/v1/billing/subscription', {
      product: 'pro',
      interval: 'year',
    });
    expect((cancelled.body?.['details'] as { reason?: string }).reason).toBe('canceled');

    await applyStripeSubscription(expanded({ ...s, status: 'past_due' }), new Date());
    const unpaid = await byAna('PUT', '/api/v1/billing/subscription', {
      product: 'pro',
      interval: 'year',
    });
    expect((unpaid.body?.['details'] as { reason?: string }).reason).toBe('unpaid');
  }, 30_000);

  it('the preview: its query validated, and 404 without a subscription (0.0.30)', async () => {
    const byUser = as(await createUser());
    const bad = await byUser(
      'GET',
      '/api/v1/billing/subscription/preview?product=tier1&interval=month',
    );
    expect(bad.status).toBe(400);
    const none = await byUser(
      'GET',
      '/api/v1/billing/subscription/preview?product=pro&interval=month',
    );
    expect(none.status).toBe(404);
    expect(none.body?.['code']).toBe(ErrorCode.UNKNOWN_SUBSCRIPTION);
  }, 30_000);

  it('the portal: 404 without a Stripe customer', async () => {
    const r = await as(await createUser())('POST', '/api/v1/billing/portal');
    // 404 with a Stripe key in the stack; 503 without one (the CI).
    expect([404, 503]).toContain(r.status);
  }, 30_000);
});
