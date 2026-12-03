import { existsSync, readFileSync } from 'node:fs';

import { sendStripeWebhook, stripeEvent } from '@klang/shared/stripe-testing';
import { expect, type FrameLocator, type Page } from '@playwright/test';

import { API } from './users.js';

/**
 * Stripe in the e2e (Klang 0.0.29, docs/06): the shared helper (`@klang/shared/stripe-testing`,
 * the same one the API tests use) pointed at the stack under test. Build the event with
 * `stripeEvent` and its objects (`stripeSubscription`, `stripeCheckoutSession`…) from there.
 */
export * from '@klang/shared/stripe-testing';

/**
 * Sends a signed event to the API under test (`E2E_API_URL`) and returns its status. The secret
 * is the one in the root `.env` (or `dev`, the API's default), as the API reads it.
 */
export async function stripeWebhook(event: object): Promise<number> {
  const response = await sendStripeWebhook(API, event);
  return response.status;
}

// --- Stripe's test mode, for real (U5) ---
//
// The API reads every subscription again from Stripe when its webhook arrives (docs/06, "volver
// a leer"), so a made-up subscription gives nothing: the plans these tests need are real
// subscriptions of Stripe's test mode, created here with the test key of the root `.env`
// (`sk_test_…`, never a live one), and their event is sent signed, as the Stripe CLI would.
// What a test creates, it deletes (`cleanUpStripe`): the test account is shared.

function rootEnv(key: string): string {
  const file = new URL('../../../../.env', import.meta.url);
  if (!existsSync(file)) return '';
  return new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(file, 'utf8'))?.[1]?.trim() ?? '';
}

/** The test secret key, or empty: only a test one is ever used. */
function secretKey(): string {
  const fromEnv = process.env['STRIPE_SECRET_KEY']?.trim() ?? '';
  const key = fromEnv === '' ? rootEnv('STRIPE_SECRET_KEY') : fromEnv;
  return key.startsWith('sk_test_') || key.startsWith('rk_test_') ? key : '';
}

/** Whether the stack can talk to Stripe's test mode (a test key in `.env`). */
export function hasStripeTestKey(): boolean {
  return secretKey() !== '';
}

type Params = Record<string, string | number | boolean | undefined>;

/** A call to Stripe's API, form-encoded as it wants. */
export async function stripeApi<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Params = {},
): Promise<T> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body.append(key, String(value));
  }
  const query = method === 'GET' && body.size > 0 ? `?${body.toString()}` : '';
  const response = await fetch(`https://api.stripe.com/v1${path}${query}`, {
    method,
    headers: {
      authorization: `Bearer ${secretKey()}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    ...(method === 'GET' ? {} : { body }),
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(`Stripe ${method} ${path}: ${json.error?.message ?? String(response.status)}`);
  }
  return json;
}

const created = {
  customers: new Set<string>(),
  clocks: new Set<string>(),
  coupons: new Set<string>(),
  promotions: new Set<string>(),
};

/**
 * Deletes what the tests created in Stripe (a customer takes its subscriptions with it). A
 * promotion code can't be deleted: it's turned off, and its coupon deleted.
 */
export async function cleanUpStripe(): Promise<void> {
  for (const clock of created.clocks) {
    await stripeApi('DELETE', `/test_helpers/test_clocks/${clock}`).catch(() => undefined);
  }
  for (const customer of created.customers) {
    await stripeApi('DELETE', `/customers/${customer}`).catch(() => undefined);
  }
  for (const promotion of created.promotions) {
    await stripeApi('POST', `/promotion_codes/${promotion}`, { active: false }).catch(
      () => undefined,
    );
  }
  for (const coupon of created.coupons) {
    await stripeApi('DELETE', `/coupons/${coupon}`).catch(() => undefined);
  }
  created.clocks.clear();
  created.customers.clear();
  created.promotions.clear();
  created.coupons.clear();
}

/**
 * A discount code as the team makes them in Stripe's Dashboard (0.0.30): a coupon (a percentage,
 * once, for some months or for ever) and a promotion code with a unique text. Deleted at the end.
 */
export async function promotionCodeForTest(input: {
  readonly percentOff: number;
  readonly duration: 'once' | 'forever' | 'repeating';
  readonly months?: number;
}): Promise<{ readonly code: string; readonly coupon: string }> {
  const coupon = await stripeApi<{ id: string }>('POST', '/coupons', {
    percent_off: input.percentOff,
    duration: input.duration,
    duration_in_months: input.months,
    name: 'Klang e2e',
  });
  created.coupons.add(coupon.id);
  const code = `E2E${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  const promotion = await stripeApi<{ id: string }>('POST', '/promotion_codes', {
    'promotion[type]': 'coupon',
    'promotion[coupon]': coupon.id,
    code,
  });
  created.promotions.add(promotion.id);
  return { code, coupon: coupon.id };
}

/** Remembers a customer the API created for a test user, to delete it at the end. */
export function forgetCustomerLater(customer: string): void {
  created.customers.add(customer);
}

const MARK = { 'metadata[test]': 'klang-e2e' };

/**
 * The origin of the stack under test, as its API reads it (`WEB_ORIGIN` of the root `.env`):
 * what a stack creates in Stripe says it (Klang 0.0.30, docs/06), so other stacks listening to
 * the same test account leave these subscriptions alone.
 */
export function stackOrigin(): string | undefined {
  const fromEnv = process.env['WEB_ORIGIN']?.trim() ?? '';
  const origin = fromEnv === '' ? rootEnv('WEB_ORIGIN') : fromEnv;
  return origin === '' ? undefined : origin;
}

/** What `stripe listen` would forward: a subscription as Stripe has it now, signed. */
export async function forwardSubscription(
  id: string,
  type = 'customer.subscription.updated',
): Promise<Record<string, unknown>> {
  const subscription = await stripeApi('GET', `/subscriptions/${id}`);
  const status = await stripeWebhook(stripeEvent(type, subscription));
  if (status !== 200) throw new Error(`The API answered ${String(status)} to the webhook.`);
  return subscription;
}

/**
 * A real subscription in Stripe's test mode (a customer of its own, paid with the test card),
 * and its `customer.subscription.created` sent to the API: the plan arrives as for real.
 */
export async function subscribeForTest(input: {
  readonly userId: string;
  readonly product: 'plus' | 'pro' | 'tier1' | 'tier2';
  readonly interval?: 'month' | 'year';
  readonly guildId?: string;
  readonly currency?: 'eur' | 'usd';
  /** A test clock, to make time pass (a renewal that fails). */
  readonly clock?: string;
}): Promise<{ readonly subscription: string; readonly customer: string }> {
  const lookupKey = `${input.product}_${input.interval ?? 'month'}`;
  const prices = await stripeApi<{ data: { id: string }[] }>('GET', '/prices', {
    'lookup_keys[]': lookupKey,
    limit: 1,
  });
  const price = prices.data[0]?.id;
  if (!price) throw new Error(`No price ${lookupKey} in Stripe: pnpm --filter @klang/api products`);
  const customer = await stripeApi<{ id: string }>('POST', '/customers', {
    ...MARK,
    'metadata[userId]': input.userId,
    payment_method: 'pm_card_visa',
    'invoice_settings[default_payment_method]': 'pm_card_visa',
    test_clock: input.clock,
  });
  created.customers.add(customer.id);
  const subscription = await stripeApi<{ id: string }>('POST', '/subscriptions', {
    customer: customer.id,
    'items[0][price]': price,
    currency: input.currency ?? 'usd',
    'metadata[userId]': input.userId,
    'metadata[product]': input.product,
    'metadata[guildId]': input.guildId,
    'metadata[klang_origin]': stackOrigin(),
    ...MARK,
  });
  await forwardSubscription(subscription.id, 'customer.subscription.created');
  return { subscription: subscription.id, customer: customer.id };
}

/** A test clock at now, deleted at the end with everything it has. */
export async function testClock(): Promise<{ readonly id: string; readonly now: number }> {
  const now = Math.floor(Date.now() / 1000);
  const clock = await stripeApi<{ id: string }>('POST', '/test_helpers/test_clocks', {
    frozen_time: now,
    name: 'klang-e2e',
  });
  created.clocks.add(clock.id);
  return { id: clock.id, now };
}

/**
 * The next renewal fails: the card becomes one that's declined and the clock goes past the end
 * of the period. Stripe tries to charge and leaves the subscription unpaid (`past_due`).
 */
export async function failNextRenewal(input: {
  readonly customer: string;
  readonly clock: { readonly id: string; readonly now: number };
}): Promise<void> {
  const failing = await stripeApi<{ id: string }>(
    'POST',
    '/payment_methods/pm_card_chargeCustomerFail/attach',
    { customer: input.customer },
  );
  await stripeApi('POST', `/customers/${input.customer}`, {
    'invoice_settings[default_payment_method]': failing.id,
  });
  // A month and a bit: the renewal's invoice is finalised an hour after it's created.
  await stripeApi('POST', `/test_helpers/test_clocks/${input.clock.id}/advance`, {
    frozen_time: input.clock.now + 32 * 24 * 60 * 60,
  });
  for (let i = 0; i < 90; i++) {
    const { status } = await stripeApi<{ status: string }>(
      'GET',
      `/test_helpers/test_clocks/${input.clock.id}`,
    );
    if (status === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error('The Stripe test clock did not finish advancing.');
}

// --- The payment dialog, by hand ---

/** Stripe's card fields (the Payment Element) inside Klang's payment dialog. */
export function checkoutFrame(page: Page): FrameLocator {
  return page.locator('[data-checkout-card] iframe').first().contentFrame();
}

/** Klang's pay button, under Stripe's fields. */
export function payButton(page: Page) {
  return page.locator('[data-checkout-pay]');
}

/**
 * Fills Stripe's card fields with a test card (4242…, or one with 3-D Secure) and presses
 * Klang's pay button. The email comes from the Stripe customer; the country, from where the
 * browser is (a postal code only if that country asks for one).
 */
export async function payInCheckout(page: Page, card = '4242 4242 4242 4242'): Promise<void> {
  const pay = payButton(page);
  await expect(pay).toBeEnabled({ timeout: 45_000 });
  const form = checkoutFrame(page);
  await form.locator('input[name="number"]').fill(card);
  await form.locator('input[name="expiry"]').fill('12 / 34');
  await form.locator('input[name="cvc"]').fill('123');
  const postal = form.locator('input[name="postalCode"]');
  if (await postal.isVisible().catch(() => false)) await postal.fill('28001');
  await pay.click();
  // While Stripe confirms, the button waits (and the dialog can't be closed).
  await expect(pay).toHaveAttribute('aria-busy', 'true');
}

/**
 * Completes Stripe's 3-D Secure test challenge ("Complete" in its test page), in the layer
 * Stripe puts over the page.
 */
export async function completeThreeDSecure(page: Page): Promise<void> {
  const deadline = Date.now() + 60_000;
  const state = { clicked: false };
  while (Date.now() < deadline) {
    let shown = false;
    for (const frame of page.frames()) {
      const button = frame.locator('#test-source-authorize-3ds');
      if (await button.isVisible().catch(() => false)) {
        shown = true;
        // The challenge slides in: a click while it moves is lost.
        await page.waitForTimeout(1500);
        await button.click().catch(() => undefined);
        state.clicked = true;
      }
    }
    if (state.clicked && !shown) return;
    await page.waitForTimeout(500);
  }
  throw new Error(
    `Stripe’s 3-D Secure challenge ${state.clicked ? 'did not go' : 'did not show'}.`,
  );
}

/**
 * Whether the payment is still in Klang's dialog. Read from the DOM, not from the dialog's
 * role: while Stripe's own layer (3-D Secure) is up, it hides the rest from screen readers.
 */
export function checkoutOpen(page: Page) {
  return page.locator('[data-checkout]');
}

/**
 * What `stripe listen` would do after a payment in the dialog: the person's Stripe
 * customer (the one the API created, `billing_customers`) and its newest subscription, or its
 * completed pass payment, signed to the API.
 */
export async function forwardPurchase(
  customer: string,
  what: 'subscription' | 'pass',
): Promise<void> {
  forgetCustomerLater(customer);
  for (let i = 0; i < 30; i++) {
    if (what === 'subscription') {
      const list = await stripeApi<{ data: { id: string }[] }>('GET', '/subscriptions', {
        customer,
        limit: 1,
      });
      const id = list.data[0]?.id;
      if (id) {
        await forwardSubscription(id, 'customer.subscription.created');
        return;
      }
    } else {
      const sessions = await stripeApi<{ data: Record<string, unknown>[] }>(
        'GET',
        '/checkout/sessions',
        { customer, status: 'complete', limit: 1 },
      );
      const session = sessions.data[0];
      if (session) {
        const status = await stripeWebhook(stripeEvent('checkout.session.completed', session));
        if (status !== 200) throw new Error(`The API answered ${String(status)}.`);
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Stripe has no ${what} for ${customer}.`);
}
