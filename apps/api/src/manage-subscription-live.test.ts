import { eq, inArray, schema } from '@klang/db';
import { approximateCharge } from '@klang/shared';
import type Stripe from 'stripe';
import { afterAll, describe, expect, it } from 'vitest';

import { openPortal } from './billing.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import {
  cancelRenewal,
  changeTerm,
  resumeRenewal,
  undoPendingChange,
} from './manage-subscription.js';
import { priceIdOf } from './stripe-catalog.js';
import { RESUME_CHANGE_KEY } from './stripe-manage.js';
import { applyStripeSubscription, syncStripeSubscription } from './stripe-webhooks.js';
import { ORIGIN_KEY, stackOrigin, stripe } from './stripe.js';

/**
 * Managing a subscription against Stripe's TEST mode, for real (Klang 0.0.29, docs/06, "Cambiar
 * de plan"): only with `STRIPE_LIVE_TEST=1` and a `sk_test_…` key, never in CI. A Plus monthly in
 * dollars on a test clock: an upgrade refused by a card that can't be charged, upgraded to Pro now (the prorated invoice, against Klang's
 * `approximateCharge` and Stripe's own preview), Pro → Plus scheduled and undone, scheduled
 * again, cancelled and resumed (the change comes back), the clock taken past the renewal (the
 * schedule applies it), monthly → yearly now, and a portal session. Deleting the test clock
 * deletes its customer and subscription; our rows go too.
 *
 *   STRIPE_LIVE_TEST=1 pnpm --filter @klang/api exec vitest run src/manage-subscription-live.test.ts
 */
const LIVE =
  process.env['STRIPE_LIVE_TEST'] === '1' &&
  (process.env['STRIPE_SECRET_KEY'] ?? '').startsWith('sk_test_');

const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
const DAY = 24 * 60 * 60;

async function createUser(): Promise<{ id: bigint; email: string }> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const email = `manage${suffix}@example.com`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `ml${suffix}`,
      displayName: 'Manage live',
      email,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { id: BigInt(me.id), email };
}

/** Moves the test clock and waits until Stripe has done everything due by then. */
async function advance(clock: string, to: number): Promise<void> {
  await stripe().testHelpers.testClocks.advance(clock, { frozen_time: to });
  for (let i = 0; i < 120; i++) {
    const current = await stripe().testHelpers.testClocks.retrieve(clock);
    if (current.status === 'ready') return;
    if (current.status === 'internal_failure') throw new Error('The test clock failed.');
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('The test clock took too long.');
}

/** What Stripe would charge now to move the subscription's item to `price` (its preview). */
async function preview(
  customer: string,
  subscription: Stripe.Subscription,
  price: string,
  at: number,
  /** A new interval: the period starts again (what Klang asks for). */
  resetPeriod = false,
): Promise<number> {
  const item = subscription.items.data[0];
  const invoice = await stripe().invoices.createPreview({
    customer,
    subscription: subscription.id,
    subscription_details: {
      items: [{ id: item?.id ?? '', price, quantity: 1 }],
      proration_behavior: 'always_invoice',
      ...(resetPeriod ? {} : { proration_date: at }),
      ...(resetPeriod ? { billing_cycle_anchor: { type: 'now' as const } } : {}),
    },
  });
  return invoice.amount_due;
}

const clocks: string[] = [];
const users: bigint[] = [];

afterAll(async () => {
  if (!LIVE) return;
  // Deleting a test clock deletes its customers, subscriptions and schedules.
  for (const clock of clocks) await stripe().testHelpers.testClocks.del(clock);
  if (users.length > 0) {
    await db.delete(schema.subscriptions).where(inArray(schema.subscriptions.userId, users));
    await db.delete(schema.billingCustomers).where(inArray(schema.billingCustomers.userId, users));
  }
});

describe.skipIf(!LIVE)('managing a subscription in Stripe test mode, for real', () => {
  it('upgrade now, schedule and undo, cancel and resume, the renewal, monthly → yearly, the portal', async () => {
    const user = await createUser();
    users.push(user.id);
    const userId = user.id;
    const start = Math.floor(Date.now() / 1000);
    const clock = await stripe().testHelpers.testClocks.create({
      frozen_time: start,
      name: 'klang-manage-live',
    });
    clocks.push(clock.id);
    const customer = await stripe().customers.create({
      email: user.email,
      test_clock: clock.id,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      address: { country: 'US', postal_code: '10001', line1: '1 Test Street', city: 'New York' },
      metadata: { userId: userId.toString(), test: 'klang-manage-live' },
    });
    await db.insert(schema.billingCustomers).values({ userId, stripeCustomerId: customer.id });

    // Bought as Checkout leaves it: Plus monthly, in dollars, tax automatic and included.
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      currency: 'usd',
      automatic_tax: { enabled: true },
      metadata: { userId: userId.toString(), product: 'plus', [ORIGIN_KEY]: stackOrigin() },
    });
    expect(created.status).toBe('active');
    await syncStripeSubscription(created.id);
    const row = async () =>
      (
        await db
          .select()
          .from(schema.subscriptions)
          .where(eq(schema.subscriptions.providerSubscriptionId, created.id))
          .limit(1)
      )[0];
    expect((await row())?.plan).toBe('plus');
    expect((await row())?.currency).toBe('usd');
    const subscription = async () =>
      stripe().subscriptions.retrieve(created.id, { expand: ['schedule.phases.items.price'] });

    // A card that can't be charged: the upgrade is refused and nothing changes.
    const defaultMethod = customer.invoice_settings.default_payment_method;
    const visa = typeof defaultMethod === 'string' ? defaultMethod : (defaultMethod?.id ?? '');
    const failing = await stripe().paymentMethods.attach('pm_card_chargeCustomerFail', {
      customer: customer.id,
    });
    await stripe().customers.update(customer.id, {
      invoice_settings: { default_payment_method: failing.id },
    });
    const declined = await changeTerm(userId, null, { product: 'pro', interval: 'month' }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(declined).toBeInstanceOf(ApiError);
    expect(((declined as ApiError).details as { reason?: string }).reason).toBe('paymentFailed');
    expect((await subscription()).items.data[0]?.price.lookup_key).toBe('plus_month');
    expect((await row())?.plan).toBe('plus');
    await stripe().customers.update(customer.id, {
      invoice_settings: { default_payment_method: visa },
    });

    // 10 days in: Plus → Pro now. Klang's estimate, Stripe's preview and the real invoice.
    const upgradeAt = start + 10 * DAY;
    await advance(clock.id, upgradeAt);
    const periodEnd = new Date((await row())?.currentPeriodEnd?.getTime() ?? 0).toISOString();
    const estimate = approximateCharge(
      { product: 'plus', interval: 'month' },
      { product: 'pro', interval: 'month' },
      periodEnd,
      upgradeAt * 1000,
    );
    const previewed = await preview(
      customer.id,
      await subscription(),
      await priceIdOf('pro_month'),
      upgradeAt,
    );
    const upgraded = await changeTerm(userId, null, { product: 'pro', interval: 'month' });
    expect(upgraded.subscription?.plan).toBe('pro');
    const afterUpgrade = await subscription();
    const invoiceId =
      typeof afterUpgrade.latest_invoice === 'string'
        ? afterUpgrade.latest_invoice
        : (afterUpgrade.latest_invoice?.id ?? '');
    const invoice = await stripe().invoices.retrieve(invoiceId);
    expect(invoice.status).toBe('paid');
    expect(invoice.billing_reason).toBe('subscription_update');
    expect(invoice.currency).toBe('usd');
    console.log(
      `Plus → Pro on day 10: estimate ${String(estimate)}, preview ${String(previewed)}, invoice ${String(invoice.amount_paid)} (tax ${String(invoice.total_taxes?.reduce((sum, t) => sum + t.amount, 0) ?? 0)})`,
    );
    expect(Math.abs(invoice.amount_paid - previewed)).toBeLessThanOrEqual(2);
    expect(Math.abs(invoice.amount_paid - estimate)).toBeLessThanOrEqual(2);
    // The renewal didn't move.
    expect(afterUpgrade.items.data[0]?.current_period_end).toBe(
      Math.floor(Date.parse(periodEnd) / 1000),
    );

    // Pro → Plus at renewal: a schedule with two phases, read back as pending.
    const scheduled = await changeTerm(userId, null, { product: 'plus', interval: 'month' });
    expect(scheduled.subscription?.plan).toBe('pro');
    expect(scheduled.subscription?.pendingChange?.product).toBe('plus');
    expect(scheduled.subscription?.pendingChange?.since).toBe(periodEnd);
    const withSchedule = await subscription();
    const schedule = withSchedule.schedule as Stripe.SubscriptionSchedule;
    expect(schedule.phases).toHaveLength(2);
    expect(schedule.end_behavior).toBe('release');
    expect((schedule.phases[1]?.items[0]?.price as Stripe.Price).lookup_key).toBe('plus_month');
    expect(schedule.phases[1]?.currency).toBe('usd');
    expect(schedule.phases[1]?.automatic_tax?.enabled).toBe(true);
    expect(schedule.phases[0]?.end_date).toBe(Math.floor(Date.parse(periodEnd) / 1000));

    // Undone: the schedule is released, nothing pending.
    const undone = await undoPendingChange(userId, null);
    expect(undone.subscription?.pendingChange).toBeNull();
    expect((await subscription()).schedule).toBeNull();

    // Scheduled again, then cancelled: Stripe won't renew, the change is remembered.
    await changeTerm(userId, null, { product: 'plus', interval: 'month' });
    const cancelled = await cancelRenewal(userId, null);
    expect(cancelled.subscription?.status).toBe('canceled');
    expect(cancelled.subscription?.pendingChange).toBeNull();
    const afterCancel = await subscription();
    expect(afterCancel.cancel_at_period_end).toBe(true);
    expect(afterCancel.schedule).toBeNull();
    expect(afterCancel.metadata[RESUME_CHANGE_KEY]).toBe('plus_month');

    // Resumed: it renews again, and the change is scheduled again.
    const resumed = await resumeRenewal(userId, null);
    expect(resumed.subscription?.status).toBe('active');
    expect(resumed.subscription?.pendingChange?.product).toBe('plus');
    const afterResume = await subscription();
    expect(afterResume.cancel_at_period_end).toBe(false);
    expect(afterResume.metadata[RESUME_CHANGE_KEY]).toBeUndefined();
    expect(afterResume.schedule).not.toBeNull();

    // Past the renewal: the schedule applies Plus, in dollars, and Stripe charges it.
    await advance(clock.id, Math.floor(Date.parse(periodEnd) / 1000) + DAY);
    await syncStripeSubscription(created.id);
    const renewed = await subscription();
    expect(renewed.items.data[0]?.price.lookup_key).toBe('plus_month');
    expect(renewed.currency).toBe('usd');
    expect((await row())?.plan).toBe('plus');
    expect((await row())?.pendingProduct).toBeNull();
    expect((await row())?.amount).toBe(499);
    const renewal = await stripe().invoices.retrieve(
      typeof renewed.latest_invoice === 'string' ? renewed.latest_invoice : '',
    );
    expect(renewal.billing_reason).toBe('subscription_cycle');
    expect(renewal.amount_paid).toBe(499);
    expect(renewal.status).toBe('paid');

    // Monthly → yearly, upgrading too (Plus monthly → Pro yearly): now, the year starts today.
    const yearAt = Math.floor(Date.parse(periodEnd) / 1000) + 5 * DAY;
    await advance(clock.id, yearAt);
    const nextEnd = new Date((await row())?.currentPeriodEnd?.getTime() ?? 0).toISOString();
    const yearEstimate = approximateCharge(
      { product: 'plus', interval: 'month' },
      { product: 'pro', interval: 'year' },
      nextEnd,
      yearAt * 1000,
    );
    const yearPreview = await preview(
      customer.id,
      await subscription(),
      await priceIdOf('pro_year'),
      yearAt,
      true,
    );
    const yearly = await changeTerm(userId, null, { product: 'pro', interval: 'year' });
    expect(yearly.subscription?.plan).toBe('pro');
    expect(yearly.subscription?.recurringInterval).toBe('year');
    const afterYear = await subscription();
    expect(afterYear.items.data[0]?.current_period_start).toBe(yearAt);
    const yearInvoice = await stripe().invoices.retrieve(
      typeof afterYear.latest_invoice === 'string' ? afterYear.latest_invoice : '',
    );
    console.log(
      `Plus monthly → Pro yearly on day 5: estimate ${String(yearEstimate)}, preview ${String(yearPreview)}, invoice ${String(yearInvoice.amount_paid)}`,
    );
    expect(yearInvoice.status).toBe('paid');
    expect(Math.abs(yearInvoice.amount_paid - yearPreview)).toBeLessThanOrEqual(2);
    expect(Math.abs(yearInvoice.amount_paid - yearEstimate)).toBeLessThanOrEqual(2);

    // The portal: a session for their customer, in their language, back to Settings.
    const portal = await openPortal(userId, 'es-ES,es;q=0.9');
    expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    const configurations = await stripe().billingPortal.configurations.list({ active: true });
    const ours = configurations.data.find((c) => c.metadata?.['klang'] === 'portal');
    expect(ours?.features.subscription_update.enabled).toBe(false);
    expect(ours?.features.subscription_cancel.enabled).toBe(false);
    expect(ours?.features.payment_method_update.enabled).toBe(true);
    expect(ours?.features.invoice_history.enabled).toBe(true);

    // Applying an old copy doesn't undo any of it.
    await applyStripeSubscription(created, new Date(Date.now() - 60_000));
    expect((await row())?.plan).toBe('pro');
  }, 600_000);
});
