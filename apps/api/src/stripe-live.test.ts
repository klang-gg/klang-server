import { eq, inArray, schema } from '@klang/db';
import { approximateCharge } from '@klang/shared';
import { afterAll, describe, expect, it } from 'vitest';

import {
  refundCharge,
  revokeNow,
  subscriptionDetails,
  subscriptionPayments,
  userPayments,
} from './admin-billing.js';
import { db } from './db.js';
import { computeMetrics } from './metrics.js';
import { cancelAndRefundRemainder } from './refunds.js';
import { stripeApi } from './stripe-api.js';
import { priceIdOf } from './stripe-catalog.js';
import { createStripeCheckout } from './stripe-checkout.js';
import { ensureStripeCustomer } from './stripe-customers.js';
import { discountedCharge, subscriptionDiscountsOf } from './stripe-discounts.js';
import {
  changeAtRenewal,
  changeNow,
  itemOf,
  previewChangeNow,
  readSubscription,
} from './stripe-manage.js';
import { applyStripeSubscription } from './stripe-webhooks.js';
import { ORIGIN_KEY, stackOrigin, stripe } from './stripe.js';

/**
 * Against Stripe's TEST mode, for real (Klang 0.0.29): only with `STRIPE_LIVE_TEST=1` and a
 * `sk_test_…` key, never in CI. It checks what the fakes of stripe-webhooks.test.ts can't: that
 * Stripe accepts the Checkout as Klang creates it, the catalogue's prices, the expansions billing
 * asks for, a prorated refund, and the staff's refunds with credit notes and the panel's reads
 * (Klang 0.0.29, U4). It needs the catalogue (`pnpm --filter @klang/api products`)
 * and the API running (users are created through it). Everything it creates in Stripe it deletes.
 *
 *   STRIPE_LIVE_TEST=1 pnpm --filter @klang/api exec vitest run src/stripe-live.test.ts
 */
const LIVE =
  process.env['STRIPE_LIVE_TEST'] === '1' &&
  (process.env['STRIPE_SECRET_KEY'] ?? '').startsWith('sk_test_');

const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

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
  const email = `live${suffix}@example.com`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `l${suffix}`,
      displayName: 'Live',
      email,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { id: BigInt(me.id), email };
}

const customers = new Set<string>();
const clocks = new Set<string>();
const coupons = new Set<string>();
const promotions = new Set<string>();
const users: bigint[] = [];

afterAll(async () => {
  if (!LIVE) return;
  for (const customer of customers) await stripeApi().deleteCustomer(customer);
  // Deleting a test clock deletes its customers and subscriptions.
  for (const clock of clocks) await stripe().testHelpers.testClocks.del(clock);
  // A promotion code can't be deleted: it's turned off, and its coupon deleted.
  for (const promotion of promotions) {
    await stripe().promotionCodes.update(promotion, { active: false });
  }
  for (const coupon of coupons) await stripe().coupons.del(coupon);
  if (users.length > 0) {
    await db.delete(schema.billingCustomers).where(inArray(schema.billingCustomers.userId, users));
    await db.delete(schema.subscriptions).where(inArray(schema.subscriptions.userId, users));
  }
});

describe.skipIf(!LIVE)('Stripe test mode, for real', () => {
  it('a Plus Checkout: for Elements, tax included and automatic, in the right language', async () => {
    const user = await createUser();
    users.push(user.id);
    const started = await createStripeCheckout({
      userId: user.id,
      email: user.email,
      lookupKey: 'plus_month',
      mode: 'subscription',
      metadata: { userId: user.id.toString(), product: 'plus' },
      returnUrl: new URL('/subscription', 'http://localhost:5721'),
      language: 'es',
    });
    const [row] = await db
      .select()
      .from(schema.billingCustomers)
      .where(eq(schema.billingCustomers.userId, user.id))
      .limit(1);
    expect(row?.stripeCustomerId).toMatch(/^cus_/);
    customers.add(row?.stripeCustomerId ?? '');

    expect(started.sessionId).toMatch(/^cs_test_/);
    expect(started.clientSecret).toContain('_secret_');
    const session = await stripe().checkout.sessions.retrieve(started.sessionId, {
      expand: ['line_items.data.price.currency_options'],
    });
    expect(session.ui_mode).toBe('elements');
    expect(session.mode).toBe('subscription');
    expect(session.status).toBe('open');
    expect(session.automatic_tax.enabled).toBe(true);
    expect(session.customer).toBe(row?.stripeCustomerId);
    expect(session.locale).toBe('es');
    expect(session.metadata).toEqual({
      userId: user.id.toString(),
      product: 'plus',
      [ORIGIN_KEY]: stackOrigin(),
    });
    expect(session.allow_promotion_codes).toBe(true);
    // The receipts and invoices Stripe emails, in the person's language (0.0.30).
    const customer = await stripe().customers.retrieve(row?.stripeCustomerId ?? '');
    expect(!customer.deleted && customer.preferred_locales).toEqual(['es']);
    expect(session.return_url).toBe(
      'http://localhost:5721/subscription?session_id={CHECKOUT_SESSION_ID}',
    );
    const item = session.line_items?.data[0];
    expect(item?.price?.lookup_key).toBe('plus_month');
    expect(item?.price?.unit_amount).toBe(499);
    expect(item?.price?.currency).toBe('eur');
    expect(item?.price?.tax_behavior).toBe('inclusive');
    expect(item?.price?.currency_options?.['usd']?.unit_amount).toBe(499);
    expect(item?.price?.currency_options?.['usd']?.tax_behavior).toBe('inclusive');
    // Not registered for tax anywhere yet (S4): the price is what's paid.
    expect(session.amount_total).toBe(499);
    console.log(
      `Checkout ${session.id}: ${String(session.amount_total)} ${session.currency ?? '?'} (tax ${String(session.total_details?.amount_tax)}), ${session.ui_mode ?? ''}, locale ${session.locale ?? ''}`,
    );
    await stripe().checkout.sessions.expire(session.id);
  }, 60_000);

  it('the pass’s Checkout: one payment, with its invoice, expiring in 31 minutes', async () => {
    const user = await createUser();
    users.push(user.id);
    const expiresAt = new Date(Date.now() + 31 * 60 * 1000);
    const started = await createStripeCheckout({
      userId: user.id,
      email: user.email,
      lookupKey: 'overture',
      mode: 'payment',
      metadata: { userId: user.id.toString(), product: 'overture' },
      returnUrl: new URL('/subscription?overture=1', 'http://localhost:5721'),
      language: 'pt-BR',
      expiresAt,
    });
    const session = await stripe().checkout.sessions.retrieve(started.sessionId);
    customers.add(typeof session.customer === 'string' ? session.customer : '');
    expect(session.mode).toBe('payment');
    expect(session.amount_total).toBe(24_900);
    expect(session.invoice_creation?.enabled).toBe(true);
    expect(session.locale).toBe('pt-BR');
    expect(session.allow_promotion_codes).toBe(true);
    expect(session.invoice_creation?.invoice_data.metadata).toMatchObject({
      [ORIGIN_KEY]: stackOrigin(),
    });
    const customer = await stripe().customers.retrieve(
      typeof session.customer === 'string' ? session.customer : '',
    );
    expect(!customer.deleted && customer.preferred_locales).toEqual(['pt-BR']);
    expect(session.expires_at).toBe(Math.floor(expiresAt.getTime() / 1000));
    await stripe().checkout.sessions.expire(session.id);
  }, 60_000);

  it('two checkouts at once make one customer', async () => {
    const user = await createUser();
    users.push(user.id);
    const [a, b] = await Promise.all([
      ensureStripeCustomer(user.id, user.email, 'en'),
      ensureStripeCustomer(user.id, user.email, 'en'),
    ]);
    customers.add(a.id);
    customers.add(b.id);
    expect(a.id).toBe(b.id);
  }, 60_000);

  it('a person who changes language gets the next receipts in the new one', async () => {
    const user = await createUser();
    users.push(user.id);
    const first = await ensureStripeCustomer(user.id, user.email, 'tr');
    customers.add(first.id);
    const read = async () => {
      const customer = await stripe().customers.retrieve(first.id);
      return customer.deleted ? null : customer.preferred_locales;
    };
    expect(await read()).toEqual(['tr']);
    // The same language: nothing to update. Another: updated, the same customer.
    expect((await ensureStripeCustomer(user.id, user.email, 'tr')).id).toBe(first.id);
    expect((await ensureStripeCustomer(user.id, user.email, 'ja')).id).toBe(first.id);
    expect(await read()).toEqual(['ja']);
  }, 60_000);

  it('a paid Plus read again with its expansions, then ended with its unused part refunded', async () => {
    const user = await createUser();
    users.push(user.id);
    const customer = await stripe().customers.create({
      email: user.email,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { userId: user.id.toString(), test: 'klang-stripe-live' },
    });
    customers.add(customer.id);
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      metadata: { userId: user.id.toString(), product: 'plus', [ORIGIN_KEY]: stackOrigin() },
    });
    expect(created.status).toBe('active');

    const readAt = new Date();
    const again = await stripeApi().retrieveSubscription(created.id);
    await applyStripeSubscription(again, readAt);
    const [row] = await db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.providerSubscriptionId, created.id))
      .limit(1);
    expect(row?.plan).toBe('plus');
    expect(row?.status).toBe('active');
    expect(row?.amount).toBe(499);
    expect(row?.provider).toBe('stripe');

    const payments = await stripeApi().paidPaymentsOf(created.id, Date.now() - 3_600_000);
    expect(payments).toHaveLength(1);
    const payment = payments[0];
    expect(payment?.amountPaid).toBe(499);
    // With the subscription's origin, which its invoice copies: a charge's webhook finds it
    // without another call (0.0.30).
    const ofPayment = await stripeApi().subscriptionOfPayment(payment?.paymentIntent ?? '');
    expect(ofPayment?.id).toBe(created.id);
    expect(ofPayment?.metadata[ORIGIN_KEY]).toBe(stackOrigin());

    await cancelAndRefundRemainder(created.id, 'Klang live test.', 'klang-live-test');
    const refunds = await stripe().refunds.list({ payment_intent: payment?.paymentIntent ?? '' });
    const refunded = refunds.data.reduce((sum, r) => sum + r.amount, 0);
    // Through a credit note on the invoice (U4), with Klang's mark on it and on its refund.
    const notes = await stripe().creditNotes.list({ invoice: payment?.invoiceId ?? '' });
    expect(notes.data).toHaveLength(1);
    expect(notes.data[0]?.refunds[0]?.amount_refunded).toBe(refunded);
    expect(notes.data[0]?.metadata).toMatchObject({ klang: 'klang-live-test' });
    expect(refunds.data[0]?.metadata).toMatchObject({ klang: 'klang-live-test' });
    // A retry finds the credit note's mark and refunds nothing more.
    expect(
      (await stripeApi().paidPaymentsOf(created.id, Date.now() - 3_600_000))[0]?.marks,
    ).toEqual(expect.arrayContaining(['klang-live-test']));
    // The period has barely started: almost all of it comes back.
    expect(refunded).toBeGreaterThanOrEqual(495);
    expect(refunded).toBeLessThanOrEqual(499);
    expect((await stripe().subscriptions.retrieve(created.id)).status).toBe('canceled');
    // Already ended: nothing more to cancel or refund.
    expect(await stripeApi().cancelSubscription(created.id)).toBe(false);
    console.log(`Subscription ${created.id}: paid 499, refunded ${String(refunded)}, cancelled`);
  }, 90_000);

  it('the staff refunds part of a payment with a credit note, sees it in the panel, and revokes', async () => {
    const [user, staff] = [await createUser(), await createUser()];
    users.push(user.id, staff.id);
    const customer = await stripe().customers.create({
      email: user.email,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      address: { country: 'ES', postal_code: '28001', city: 'Madrid', line1: 'Calle 1' },
      metadata: { userId: user.id.toString(), test: 'klang-stripe-live' },
    });
    customers.add(customer.id);
    await db
      .insert(schema.billingCustomers)
      .values({ userId: user.id, stripeCustomerId: customer.id });
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      automatic_tax: { enabled: true },
      metadata: { userId: user.id.toString(), product: 'plus', [ORIGIN_KEY]: stackOrigin() },
    });
    expect(created.status).toBe('active');
    await applyStripeSubscription(await stripeApi().retrieveSubscription(created.id), new Date());
    const [row] = await db
      .select({ id: schema.subscriptions.id })
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.providerSubscriptionId, created.id))
      .limit(1);
    if (!row) throw new Error('Not applied.');

    // The panel's payments: the charge, with its invoice (its link and its tax) and our subscription.
    const page = await userPayments(user.id, undefined);
    expect(page.next).toBeNull();
    expect(page.items).toHaveLength(1);
    const payment = page.items[0];
    expect(payment).toMatchObject({
      status: 'paid',
      total: 499,
      tax: 0,
      refunded: 0,
      refundable: 499,
      currency: 'eur',
      providerSubscriptionId: created.id,
      subscriptionId: row.id.toString(),
    });
    expect(payment?.id).toMatch(/^(ch|py)_/);
    expect(payment?.invoice?.id).toMatch(/^in_/);
    expect(payment?.invoice?.url).toMatch(/^https:\/\//);
    expect((await subscriptionPayments(row.id, undefined)).items.map((p) => p.id)).toEqual([
      payment?.id,
    ]);

    // A partial refund, as the staff does it: a credit note of 1.50 on that invoice.
    await refundCharge(
      payment?.id ?? '',
      { amount: 150, reason: 'requested_by_customer', comment: 'Klang live test (staff).' },
      staff.id,
    );
    const notes = await stripe().creditNotes.list({ invoice: payment?.invoice?.id ?? '' });
    expect(notes.data).toHaveLength(1);
    const note = notes.data[0];
    expect(note?.total).toBe(150);
    expect(note?.metadata).toMatchObject({ klang: 'staff', reason: 'requested_by_customer' });
    const refundId = note?.refunds[0]?.refund;
    const refund = await stripe().refunds.retrieve(
      typeof refundId === 'string' ? refundId : (refundId?.id ?? ''),
    );
    expect(refund.amount).toBe(150);
    expect(refund.metadata).toMatchObject({ klang: 'staff', comment: 'Klang live test (staff).' });
    const invoice = await stripe().invoices.retrieve(payment?.invoice?.id ?? '');
    expect(invoice.post_payment_credit_notes_amount).toBe(150);

    const after = (await userPayments(user.id, undefined)).items[0];
    expect(after).toMatchObject({ status: 'partially_refunded', refunded: 150, refundable: 349 });
    expect(after?.refunds[0]).toMatchObject({ amount: 150, reason: 'requested_by_customer' });

    // More than what's left: refused before Stripe.
    await expect(
      refundCharge(
        after?.id ?? '',
        { amount: 350, reason: 'duplicate', comment: 'Too much.' },
        staff.id,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Revoked now, without a refund: cancelled in Stripe, and our copy ends at once.
    await revokeNow(row.id, staff.id, 'Klang live test (revoke).');
    expect((await stripe().subscriptions.retrieve(created.id)).status).toBe('canceled');
    expect((await subscriptionDetails(row.id)).status).toBe('expired');
    expect((await stripe().creditNotes.list({ invoice: invoice.id })).data).toHaveLength(1);
    console.log(
      `Payment ${payment?.id ?? ''}: 499, credit note ${note?.id ?? ''} of 150 (refund ${refund.id}), revoked`,
    );
  }, 120_000);
  it('a Plus bought with a discount code: refunds, the panel and changes go by what was paid', async () => {
    const [user, staff] = [await createUser(), await createUser()];
    users.push(user.id, staff.id);
    // A code as the team would make it in the Dashboard: half price, for ever.
    const coupon = await stripe().coupons.create({
      percent_off: 50,
      duration: 'forever',
      name: 'Klang live test',
    });
    coupons.add(coupon.id);
    const code = `KLANGLIVE${Date.now().toString(36).toUpperCase()}`;
    const promotion = await stripe().promotionCodes.create({
      promotion: { type: 'coupon', coupon: coupon.id },
      code,
    });
    promotions.add(promotion.id);
    const customer = await stripe().customers.create({
      email: user.email,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { userId: user.id.toString(), test: 'klang-stripe-live' },
    });
    customers.add(customer.id);
    await db
      .insert(schema.billingCustomers)
      .values({ userId: user.id, stripeCustomerId: customer.id });
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      currency: 'eur',
      discounts: [{ promotion_code: promotion.id }],
      metadata: { userId: user.id.toString(), product: 'plus', [ORIGIN_KEY]: stackOrigin() },
    });
    expect(created.status).toBe('active');
    await applyStripeSubscription(await stripeApi().retrieveSubscription(created.id), new Date());

    // Paid: 2.49 (4.99 less 2.50), and that's what a prorated refund starts from.
    const payments = await stripeApi().paidPaymentsOf(created.id, Date.now() - 3_600_000);
    expect(payments[0]?.amountPaid).toBe(249);

    // The panel: the discount, its code and its amount, on the payment.
    const listed = (await userPayments(user.id, undefined)).items[0];
    expect(listed).toMatchObject({
      total: 249,
      refundable: 249,
      discount: { amount: 250, codes: [code] },
    });

    // Upgrading now: Stripe's preview, not the list prices', is what's charged.
    const managed = await readSubscription(created.id);
    const preview = await previewChangeNow(managed, { product: 'pro', interval: 'month' });
    const listPrice = approximateCharge(
      { product: 'plus', interval: 'month' },
      { product: 'pro', interval: 'month' },
      new Date(itemOf(managed).current_period_end * 1000).toISOString(),
    );
    expect(Math.abs(preview.amountDue - Math.round(listPrice / 2))).toBeLessThanOrEqual(2);
    // Upgraded for real: Stripe charges what it previewed, and the discount stays.
    await changeNow(managed, { product: 'pro', interval: 'month' });
    const upgraded = await stripe().subscriptions.retrieve(created.id, {
      expand: ['latest_invoice'],
    });
    const upgrade = upgraded.latest_invoice;
    if (upgrade === null || typeof upgrade === 'string') throw new Error('No invoice.');
    expect(Math.abs(upgrade.amount_paid - preview.amountDue)).toBeLessThanOrEqual(1);
    expect(upgraded.discounts).toEqual(created.discounts);

    // A change at renewal keeps the discount: the same one, in both phases.
    await changeAtRenewal(await readSubscription(created.id), {
      product: 'plus',
      interval: 'year',
    });
    const scheduled = await stripe().subscriptions.retrieve(created.id, { expand: ['schedule'] });
    const discountId = created.discounts[0];
    expect(scheduled.discounts).toEqual([discountId]);
    const schedule = scheduled.schedule;
    if (schedule === null || typeof schedule === 'string') throw new Error('No schedule.');
    expect(schedule.phases.map((phase) => phase.discounts.map((d) => d.discount))).toEqual([
      [discountId],
      [discountId],
    ]);

    // Ended early: the unused part of what was paid (2.49 and the discounted upgrade), not of
    // the list prices.
    await cancelAndRefundRemainder(created.id, 'Klang live test.', 'klang-live-test');
    const paid = 249 + upgrade.amount_paid;
    const notes = await stripe().creditNotes.list({ customer: customer.id, limit: 10 });
    const refunded = notes.data.reduce((sum, note) => sum + note.total, 0);
    expect(refunded).toBeGreaterThanOrEqual(paid - 6);
    expect(refunded).toBeLessThanOrEqual(paid);
    console.log(
      `Discounted ${created.id}: paid 249 with ${code}, upgrade preview ${String(preview.amountDue)} (list ${String(listPrice)}) charged ${String(upgrade.amount_paid)}, refunded ${String(refunded)} of ${String(paid)}`,
    );
  }, 120_000);

  it('an upgrade with a code for 3 months: the panel shows the code on the prorated payment (0.0.31)', async () => {
    const user = await createUser();
    users.push(user.id);
    const coupon = await stripe().coupons.create({
      percent_off: 20,
      duration: 'repeating',
      duration_in_months: 3,
      name: 'Klang live test (3 months)',
    });
    coupons.add(coupon.id);
    const code = `KLANG3M${Date.now().toString(36).toUpperCase()}`;
    const promotion = await stripe().promotionCodes.create({
      promotion: { type: 'coupon', coupon: coupon.id },
      code,
    });
    promotions.add(promotion.id);
    const customer = await stripe().customers.create({
      email: user.email,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { userId: user.id.toString(), test: 'klang-stripe-live' },
    });
    customers.add(customer.id);
    await db
      .insert(schema.billingCustomers)
      .values({ userId: user.id, stripeCustomerId: customer.id });
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      currency: 'eur',
      discounts: [{ promotion_code: promotion.id }],
      metadata: { userId: user.id.toString(), product: 'plus', [ORIGIN_KEY]: stackOrigin() },
    });
    await applyStripeSubscription(await stripeApi().retrieveSubscription(created.id), new Date());

    const managed = await readSubscription(created.id);
    const listPrice = approximateCharge(
      { product: 'plus', interval: 'month' },
      { product: 'pro', interval: 'month' },
      new Date(itemOf(managed).current_period_end * 1000).toISOString(),
    );
    await changeNow(managed, { product: 'pro', interval: 'month' });
    const upgraded = await stripe().subscriptions.retrieve(created.id, {
      expand: ['latest_invoice'],
    });
    const invoice = upgraded.latest_invoice;
    if (invoice === null || typeof invoice === 'string') throw new Error('No invoice.');
    // What Stripe does: the discount inside the prorated lines, and 0 in the totals.
    expect((invoice.total_discount_amounts ?? []).reduce((sum, d) => sum + d.amount, 0)).toBe(0);

    const [upgrade, first] = (await userPayments(user.id, undefined)).items;
    expect(first?.discount).toEqual({ amount: 100, codes: [code], prorated: false });
    expect(upgrade?.total).toBe(invoice.amount_paid);
    expect(upgrade?.discount).toMatchObject({ codes: [code], prorated: true });
    // What it took off: the list price's difference less what was charged, to a cent or two
    // (the estimate rounds the period too).
    const off = upgrade?.discount?.amount ?? 0;
    expect(Math.abs(off - (listPrice - invoice.amount_paid))).toBeLessThanOrEqual(2);
    console.log(
      `Upgrade ${created.id} with ${code}: charged ${String(invoice.amount_paid)}, list ${String(listPrice)}, the panel says ${String(off)} off in the proration`,
    );
  }, 120_000);

  it('the MRR counts what the codes leave of each subscription (0.0.31)', async () => {
    const before = await computeMetrics();
    // Three Plus or Pro in euros, as the team's codes would leave them.
    const cases = [
      {
        lookup: 'plus_month',
        product: 'plus',
        coupon: { percent_off: 20, duration: 'repeating', duration_in_months: 3 },
        charged: 399,
      },
      {
        lookup: 'pro_month',
        product: 'pro',
        coupon: { amount_off: 100, currency: 'eur', duration: 'forever' },
        charged: 899,
      },
      // Once is a one-off: not recurring revenue.
      {
        lookup: 'plus_month',
        product: 'plus',
        coupon: { percent_off: 50, duration: 'once' },
        charged: 499,
      },
    ] as const;
    for (const c of cases) {
      const user = await createUser();
      users.push(user.id);
      const coupon = await stripe().coupons.create({ ...c.coupon, name: 'Klang live test (MRR)' });
      coupons.add(coupon.id);
      const customer = await stripe().customers.create({
        email: user.email,
        payment_method: 'pm_card_visa',
        invoice_settings: { default_payment_method: 'pm_card_visa' },
        metadata: { userId: user.id.toString(), test: 'klang-stripe-live' },
      });
      customers.add(customer.id);
      const created = await stripe().subscriptions.create({
        customer: customer.id,
        items: [{ price: await priceIdOf(c.lookup) }],
        currency: 'eur',
        discounts: [{ coupon: coupon.id }],
        metadata: { userId: user.id.toString(), product: c.product, [ORIGIN_KEY]: stackOrigin() },
      });
      await applyStripeSubscription(await stripeApi().retrieveSubscription(created.id), new Date());
    }
    const after = await computeMetrics();
    const eur = (m: typeof after) =>
      m.mrrInOtherCurrencies.find((o) => o.currency === 'eur') ?? {
        mrr: 0,
        subscriptions: 0,
        discount: 0,
      };
    expect(after.discountsUnavailable).toBe(false);
    expect(eur(after).subscriptions - eur(before).subscriptions).toBe(3);
    expect(eur(after).mrr - eur(before).mrr).toBe(399 + 899 + 499);
    expect((eur(after).discount ?? 0) - (eur(before).discount ?? 0)).toBe(100 + 100);
    console.log(
      `MRR in euros: ${String(eur(before).mrr)} -> ${String(eur(after).mrr)}, discounts ${String(eur(before).discount)} -> ${String(eur(after).discount)}`,
    );
  }, 180_000);

  it('a code for 3 months stops taking off when it ends (a test clock, 0.0.31)', async () => {
    const start = Math.floor(Date.now() / 1000);
    const clock = await stripe().testHelpers.testClocks.create({
      frozen_time: start,
      name: 'klang-live-mrr',
    });
    clocks.add(clock.id);
    const coupon = await stripe().coupons.create({
      percent_off: 20,
      duration: 'repeating',
      duration_in_months: 3,
      name: 'Klang live test (clock)',
    });
    coupons.add(coupon.id);
    const customer = await stripe().customers.create({
      email: 'klang-live-clock@example.com',
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      test_clock: clock.id,
      metadata: { test: 'klang-stripe-live' },
    });
    const created = await stripe().subscriptions.create({
      customer: customer.id,
      items: [{ price: await priceIdOf('plus_month') }],
      currency: 'eur',
      discounts: [{ coupon: coupon.id }],
      metadata: { test: 'klang-stripe-live', [ORIGIN_KEY]: stackOrigin() },
    });
    const charge = async () => {
      const read = await stripe().subscriptions.retrieve(created.id, {
        expand: ['discounts.source.coupon'],
      });
      const discounts = subscriptionDiscountsOf(read);
      return discounts === null ? 499 : discountedCharge(499, 'eur', discounts);
    };
    const advance = async (to: number) => {
      await stripe().testHelpers.testClocks.advance(clock.id, { frozen_time: to });
      for (let i = 0; i < 90; i++) {
        const current = await stripe().testHelpers.testClocks.retrieve(clock.id);
        if (current.status === 'ready') return;
        if (current.status === 'internal_failure') throw new Error('The test clock failed.');
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      throw new Error('The test clock took too long.');
    };
    const DAY = 24 * 60 * 60;
    expect(await charge()).toBe(399);
    // In its third month: still discounted.
    await advance(start + 62 * DAY);
    expect(await charge()).toBe(399);
    // Past the third renewal: the list price.
    await advance(start + 93 * DAY);
    expect(await charge()).toBe(499);
    const invoices = await stripe().invoices.list({ subscription: created.id, limit: 10 });
    console.log(
      `Clock ${clock.id}: paid ${invoices.data
        .map((i) => String(i.amount_paid))
        .reverse()
        .join(', ')}`,
    );
  }, 300_000);
});
