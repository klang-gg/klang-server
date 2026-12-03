import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { sql } from './utils/staff.js';
import {
  checkoutFrame,
  checkoutOpen,
  cleanUpStripe,
  completeThreeDSecure,
  failNextRenewal,
  forgetCustomerLater,
  forwardPurchase,
  forwardSubscription,
  hasStripeTestKey,
  payButton,
  payInCheckout,
  promotionCodeForTest,
  stripeApi,
  subscribeForTest,
  testClock,
} from './utils/stripe.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

// Fake microphone and screen, for the screen-share quality tests.
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

/**
 * Phase 8 acceptance criterion (docs/07-roadmap.md), with Stripe since 0.0.29 (acceptance 1):
 *
 *   "A full purchase raises the server's tier in under 5 seconds without reloading the page."
 *
 * The purchase goes against Stripe's test mode for real (test cards, nothing is charged): the
 * card fields (Stripe's Elements) inside Klang's payment dialog, filled in their iframe and paid
 * with Klang's button. It doesn't run unless asked:
 *
 *   STRIPE_LIVE_TEST=1 pnpm --filter @klang/web test:e2e subscriptions
 *
 * It needs the test keys in `.env` and the catalogue created (`pnpm --filter @klang/api
 * products`). Without the Stripe CLI the webhook doesn't arrive, so the test forwards it, signed,
 * as `stripe listen` would (e2e/utils/stripe.ts). That repeating a webhook doesn't duplicate
 * anything is in apps/api/src/stripe-webhooks.test.ts.
 *
 * The plans the other tests need are real subscriptions of Stripe's test mode too (the API reads
 * each one again from Stripe when its webhook arrives): they run when `.env` has a test key.
 */
const THRESHOLD_MS = 5000;

/** With `E2E_CAPTURAS` (a folder), it saves there the screenshots of the quality picker. */
const SCREENSHOTS = process.env['E2E_CAPTURAS'];

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  mkdirSync(SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOTS, `${name}.png`) });
}

async function accountWithServer(): Promise<{
  ana: TestUser;
  server: { id: string; name: string };
}> {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: `Mejorable ${suffix}` },
  });
  return { ana, server: (await created.json()) as { id: string; name: string } };
}

/** Where the tests that pay leave their screenshots of the payment dialog (`E2E_CAPTURAS`). */
const live = process.env['STRIPE_LIVE_TEST'] === '1';

test.afterAll(async () => {
  await cleanUpStripe();
});

/** The person's Stripe customer, created by the API when the payment opened. */
function customerOf(user: TestUser): string {
  return sql(`select stripe_customer_id from billing_customers where user_id = ${user.id}`);
}

test('buying Tier 2 inside the app raises it on the server, without reloading', async ({
  page,
}) => {
  test.skip(!live || !hasStripeTestKey(), 'Only with STRIPE_LIVE_TEST=1: it buys on Stripe.');
  test.setTimeout(180_000);
  const { ana, server } = await accountWithServer();
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);

  // A mark on the page: if it reloaded, it would disappear.
  await page.evaluate(() => {
    (window as unknown as { notReloaded: boolean }).notReloaded = true;
  });

  await page.getByRole('button', { name: server.name }).click();
  await page.getByRole('menuitem', { name: 'Mejorar el servidor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Mejorar el servidor' });
  await expect(dialog).toContainText('está en el plan gratis');
  await dialog.getByRole('button', { name: 'Mejorar a Tier 2' }).click();

  // Klang's payment dialog, on the same page, with Stripe's card fields in it: the server's
  // dialog steps aside while paying. The summary and the button are Klang's.
  const payment = page.getByRole('dialog', { name: `Mejorar ${server.name} a Tier 2` });
  await expect(payment).toContainText('El pago lo gestiona Stripe');
  await expect(payment.locator('[data-checkout-summary]')).toContainText(
    `Para ${server.name}. Se renueva cada mes hasta que lo canceles.`,
  );
  await expect(payButton(page)).toHaveText('Suscribirme');
  await expect(dialog).toBeHidden();
  await screenshot(page, 'checkout-tier2');
  await payInCheckout(page);
  const clicked = Date.now();

  // Paid: the payment dialog closes (Stripe confirmed it) and the server's comes back.
  await expect(payment).toBeHidden({ timeout: 60_000 });
  await expect(dialog).toBeVisible();
  const paidAt = Date.now();
  // Without the Stripe CLI, the webhook is forwarded here, as `stripe listen` would.
  await forwardPurchase(customerOf(ana), 'subscription');
  await expect(dialog).toContainText('tiene Tier 2', { timeout: 30_000 });
  const raised = Date.now();
  const sinceConfirmation = raised - paidAt;
  console.log(
    `
  since «Pay»                 ${String(raised - clicked)} ms
  since the confirmation      ${String(sinceConfirmation)} ms  (max ${String(THRESHOLD_MS)}, the forwarding included)
`,
  );
  expect(sinceConfirmation).toBeLessThan(THRESHOLD_MS);
  expect(
    await page.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded),
  ).toBe(true);
  await expect(checkoutOpen(page)).toHaveCount(0);
});

test('a card with 3-D Secure pays inside the dialog too', async ({ page }) => {
  test.skip(!live || !hasStripeTestKey(), 'Only with STRIPE_LIVE_TEST=1: it buys on Stripe.');
  test.setTimeout(180_000);
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  await page.goto('/settings/subscription');
  await page
    .getByRole('region', { name: 'Plus' })
    .getByRole('button', { name: 'Mejorar a Plus' })
    .click();
  const payment = page.getByRole('dialog', { name: 'Mejorar a Plus' });
  await expect(payment).toBeVisible();
  // Stripe's test card that always asks for 3-D Secure: the challenge shows over Klang's
  // dialog and can be completed (a modal dialog must not block it).
  await payInCheckout(page, '4000 0027 6000 3184');
  await completeThreeDSecure(page);
  // Paid: the dialog goes (Stripe confirmed it).
  await expect(checkoutOpen(page)).toHaveCount(0, { timeout: 60_000 });
  await forwardPurchase(customerOf(ana), 'subscription');
  // Settings comes back with the plan, and it's celebrated.
  await expect(page.getByRole('dialog', { name: 'Ajustes' })).toContainText('Tu plan: Plus', {
    timeout: 30_000,
  });
  await expect(page.locator('[data-celebration="confetti"]')).toBeAttached();
});

test('closing the payment dialog leaves things as they were', async ({ page }) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env.');
  test.setTimeout(90_000);
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  await page.goto('/settings/subscription');
  await page
    .getByRole('region', { name: 'Pro' })
    .getByRole('button', { name: 'Mejorar a Pro' })
    .click();
  const payment = page.getByRole('dialog', { name: 'Mejorar a Pro' });
  await expect(payment).toBeVisible();
  // Stripe's card fields load inside it; a click outside doesn't throw it away.
  await expect(checkoutFrame(page).locator('input[name="number"]')).toBeVisible({
    timeout: 45_000,
  });
  await expect(payButton(page)).toBeEnabled();
  await page.mouse.click(5, 5);
  await expect(payment).toBeVisible();
  // Closed: Settings comes back as it was, with nothing bought and nothing to celebrate.
  await page.keyboard.press('Escape');
  await expect(payment).toBeHidden();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await expect(settings).toContainText('Tu plan: Gratis');
  await expect(settings.getByRole('button', { name: 'Mejorar a Pro' })).toBeEnabled();
  await expect(checkoutOpen(page)).toHaveCount(0);
  // Opening the payment made her Stripe customer (the test account is shared): deleted at the end.
  forgetCustomerLater(customerOf(ana));
});

/** Opens the payment of Plus from Settings and waits for Stripe's fields. */
async function openPlusPayment(page: Page) {
  await page.goto('/settings/subscription');
  await page
    .getByRole('region', { name: 'Plus' })
    .getByRole('button', { name: 'Mejorar a Plus' })
    .click();
  const payment = page.getByRole('dialog', { name: 'Mejorar a Plus' });
  await expect(payButton(page)).toBeEnabled({ timeout: 45_000 });
  return payment;
}

test('a discount code in the payment dialog: refused in Klang’s words, applied, removed (0.0.30)', async ({
  page,
}) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env.');
  test.setTimeout(live ? 180_000 : 120_000);
  // Codes as the team makes them in Stripe's Dashboard: half price for ever, and only once.
  const half = await promotionCodeForTest({ percentOff: 50, duration: 'forever' });
  const firstOnly = await promotionCodeForTest({ percentOff: 50, duration: 'once' });
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  const payment = await openPlusPayment(page);
  forgetCustomerLater(customerOf(ana));
  const summary = payment.locator('[data-checkout-summary]');
  const total = summary.locator('[data-checkout-total]');
  const listPrice = (await total.textContent()) ?? '';
  expect(listPrice).not.toBe('');

  // A code that doesn't exist: Klang's sentence, in Spanish, and the price as it was.
  await payment.getByRole('button', { name: '¿Tienes un código?' }).click();
  const field = payment.getByLabel('Código de descuento');
  await expect(field).toBeFocused();
  await field.fill('NOEXISTE');
  await payment.getByRole('button', { name: 'Aplicar' }).click();
  await expect(payment.getByRole('alert')).toHaveText(
    'Ese código no existe o ha caducado. Comprueba cómo está escrito.',
  );
  await expect(total).toHaveText(listPrice);

  // Only the first payment: Stripe's figures in Klang's summary, the price before it struck
  // out, what's paid today and what comes after.
  await field.fill(firstOnly.code);
  await field.press('Enter');
  const line = payment.locator('[data-checkout-discount]');
  await expect(line).toContainText(firstOnly.code);
  await expect(line).toContainText('Solo en el primer pago.');
  await expect(total).not.toHaveText(listPrice);
  await expect(summary.locator('s')).toContainText(listPrice);
  await expect(summary).toContainText('hoy');
  await expect(summary.locator('[data-checkout-then]')).toHaveText(`Después, ${listPrice} al mes.`);
  await expect(payButton(page)).toBeFocused();

  // Taken off: the price and the link come back.
  await line.getByRole('button', { name: 'Quitar el código' }).click();
  await expect(line).toHaveCount(0);
  await expect(total).toHaveText(listPrice);
  await expect(summary.locator('[data-checkout-then]')).toHaveCount(0);

  // Half price for ever: every period, so no "then".
  await payment.getByRole('button', { name: '¿Tienes un código?' }).click();
  await field.fill(half.code);
  await field.press('Enter');
  await expect(line).toContainText('En cada renovación.');
  await expect(summary).toContainText('al mes');
  await expect(summary.locator('[data-checkout-then]')).toHaveCount(0);
  if (!live) return;

  // Paid with it: Stripe charged the discounted price, and Plus arrives as always.
  const discounted = (await total.textContent()) ?? '';
  await payInCheckout(page);
  await expect(checkoutOpen(page)).toHaveCount(0, { timeout: 60_000 });
  await forwardPurchase(customerOf(ana), 'subscription');
  await expect(page.getByRole('dialog', { name: 'Ajustes' })).toContainText('Tu plan: Plus', {
    timeout: 30_000,
  });
  const invoices = await stripeApi<{
    data: { amount_paid: number; total_discount_amounts: { amount: number }[] }[];
  }>('GET', '/invoices', { customer: customerOf(ana), limit: 1 });
  const invoice = invoices.data[0];
  expect(invoice?.total_discount_amounts[0]?.amount).toBeGreaterThan(0);
  expect((invoice?.amount_paid ?? 0) + (invoice?.total_discount_amounts[0]?.amount ?? 0)).toBe(499);
  console.log(`Paid ${discounted} (list ${listPrice}): ${String(invoice?.amount_paid)} in Stripe`);

  // Moving up to Pro: the confirmation says what Stripe will charge with the discount, not the
  // list prices' estimate.
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('button', { name: 'Cambiar a Pro' }).click();
  const confirm = page.getByRole('dialog', { name: '¿Pasar a Pro mensual?' });
  await expect(confirm).toContainText(
    'Es lo que cobra Stripe, con tu descuento y los impuestos incluidos.',
    { timeout: 15_000 },
  );
  await confirm.getByRole('button', { name: 'Pasar a Pro mensual' }).click();
  await expect(settings).toContainText('Tu plan: Pro', { timeout: 30_000 });
});

test('the discount code, in both themes and on a phone (screenshots for docs/08)', async ({
  page,
}) => {
  test.skip(!SCREENSHOTS || !hasStripeTestKey(), 'Only with E2E_CAPTURAS and a Stripe test key.');
  test.setTimeout(300_000);
  const { code } = await promotionCodeForTest({ percentOff: 20, duration: 'repeating', months: 3 });
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  for (const theme of ['dark', 'light'] as const) {
    for (const [device, size] of [
      ['desktop', { width: 1280, height: 860 }],
      ['phone', { width: 390, height: 844 }],
    ] as const) {
      // The account's theme, as Settings › Appearance saves it: Stripe's fields read it on opening.
      const ctx = await apiRequest.newContext();
      const saved = await ctx.patch(`${API}/api/v1/users/@me/settings`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: { theme },
      });
      expect(saved.ok()).toBe(true);
      await page.setViewportSize(size);
      const payment = await openPlusPayment(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const shot = async (state: string) => {
        // After the 200 ms fade of what just appeared.
        await page.waitForTimeout(300);
        await screenshot(page, `code-${state}-${theme}-${device}`);
      };
      await shot('closed');
      await payment.getByRole('button', { name: '¿Tienes un código?' }).click();
      const field = payment.getByLabel('Código de descuento');
      await shot('open');
      await field.fill('NOEXISTE');
      await field.press('Enter');
      await expect(payment.getByRole('alert')).toBeVisible();
      await shot('error');
      await field.fill(code);
      await field.press('Enter');
      await expect(payment.locator('[data-checkout-discount]')).toBeVisible();
      await page.mouse.move(0, 0);
      await shot('applied');
      await page.keyboard.press('Escape');
      await expect(payment).toBeHidden();
    }
  }
  forgetCustomerLater(customerOf(ana));
});

test('what happens in Stripe shows in Settings right away, a failed payment too', async ({
  page,
}) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env: the plan is a real one.');
  test.setTimeout(180_000);
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  const settings = page.getByRole('dialog');
  await expect(settings).toContainText('Tu plan: Gratis');

  // A Plus in euros, on a test clock: the time of the renewal can be made to come.
  const clock = await testClock();
  const { subscription, customer } = await subscribeForTest({
    userId: ana.id,
    product: 'plus',
    currency: 'eur',
    clock: clock.id,
  });
  await expect(settings).toContainText('Tu plan: Plus');
  await expect(settings.getByRole('region', { name: 'Plus' })).toContainText('Tu plan');
  await expect(settings).toContainText('Se renueva el');

  // The renewal can't be charged: a notice with its date, in Settings and at the top of the
  // app.
  await failNextRenewal({ customer, clock });
  await forwardSubscription(subscription);
  await expect(settings.getByRole('alert')).toContainText('No se ha podido cobrar tu Plus', {
    timeout: 20_000,
  });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alert').filter({ hasText: 'No se ha podido cobrar' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actualizar el pago' })).toBeVisible();
});

test('unregistered, the subscription invites to register first', async ({ page }) => {
  const anonymous = await createUser(await apiRequest.newContext(), 'Luis');
  await signIn(page, anonymous);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  await expect(page.getByRole('link', { name: 'Registrar mi cuenta' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mejorar a Plus' })).toBeDisabled();
});

test('upgrading is always at hand in the list, without the accent colour', async ({ page }) => {
  const { ana } = await accountWithServer();
  await signIn(page, ana);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Mejorar a Plus' }).click();
  await expect(page.getByRole('tab', { name: 'Suscripción', selected: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Plus' })).toContainText(
    'Apoyar al creador de Klang y al mantenimiento de la aplicación',
  );
  // In dollars without a country (no Cloudflare in development), as Intl writes them in
  // Spanish (with a non-breaking space before `US$`).
  await expect(page.getByRole('region', { name: 'Plus' })).toContainText(/4,99\sUS\$/);
  await expect(page.getByRole('region', { name: 'Pro' })).toContainText(/9,99\sUS\$/);
});

/** The buttons and links of Settings › Subscription painted in the accent, by their text. */
async function violetActions(page: Page): Promise<string[]> {
  await page.mouse.move(0, 0);
  return page.getByRole('tabpanel', { name: 'Suscripción' }).evaluate((section) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return [...section.querySelectorAll('button, a')]
      .filter((element) => getComputedStyle(element).backgroundColor === accent)
      .map((element) => element.textContent.trim());
  });
}

test('one violet in Settings › Subscription: the pass while it is on sale, upgrading otherwise', async ({
  page,
}) => {
  const { ana } = await accountWithServer();
  await signIn(page, ana);

  // The pass on sale and buyable (the `.env` dates decide the real phase: it's faked here).
  await page.route('**/api/v1/overture', (route) =>
    route.fulfill({
      json: {
        phase: 'public',
        closedBy: null,
        dates: { presale: null, publicSale: null, closesAt: null },
        total: 500,
        sold: 120,
        left: 380,
        price: 24_900,
        currency: 'usd',
        founders: [],
      },
    }),
  );
  await page.route('**/api/v1/overture/me', (route) =>
    route.fulfill({ json: { canBuy: true, nextNumber: 121, pass: null } }),
  );
  await page.goto('/settings/subscription');
  await expect(page.getByRole('button', { name: 'Consigue tu pase' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mejorar a Pro' })).toBeVisible();
  expect(await violetActions(page)).toEqual(['Consigue tu pase']);

  // Without it, the violet goes back to upgrading.
  await page.unrouteAll();
  await page.route('**/api/v1/overture/me', (route) =>
    route.fulfill({ json: { canBuy: false, nextNumber: null, pass: null } }),
  );
  await page.goto('/settings/subscription');
  await expect(page.getByRole('button', { name: 'Mejorar a Pro' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Consigue tu pase' })).toHaveCount(0);
  expect(await violetActions(page)).toEqual(['Mejorar a Pro']);
});

test("screen quality: what the plan doesn't give leads to upgrading the account or the server", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { ana, server } = await accountWithServer();
  const ctx = await apiRequest.newContext();
  await callApi(ctx, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await page.getByRole('button', { name: 'Calidad de tu pantalla' }).click();
  await expect(page.getByRole('menuitem', { name: /720p a 30 fps/ })).toContainText('');
  // The four, and free all but 720p with their padlock (0.0.18: 1440p at 60 fps, new).
  for (const name of [/1080p a 30 fps/, /1080p a 60 fps/, /1440p a 60 fps/]) {
    await expect(page.getByRole('menuitem', { name }).getByLabel('Necesita mejorar')).toBeVisible();
  }
  await expect(
    page.getByRole('menuitem', { name: /720p a 30 fps/ }).getByLabel('Necesita mejorar'),
  ).toHaveCount(0);
  await screenshot(page, 'quality-picker-free');
  // 1080p at 60 fps is Plus's or Tier 1's since 0.0.18; 1440p, Pro's or Tier 2's.
  await page.getByRole('menuitem', { name: /1080p a 60 fps/ }).click();
  const upgrade = page.getByRole('dialog', { name: 'Más calidad para tu pantalla' });
  await expect(upgrade).toContainText('es de Plus, o de cualquiera en un servidor con Tier 1');
  await page.keyboard.press('Escape');
  await expect(upgrade).toHaveCount(0);

  await page.getByRole('button', { name: 'Calidad de tu pantalla' }).click();
  await page.getByRole('menuitem', { name: /1440p a 60 fps/ }).click();
  await expect(upgrade).toContainText('es de Pro, o de cualquiera en un servidor con Tier 2');
  await screenshot(page, 'quality-picker-free-1440p');
  await upgrade.getByRole('button', { name: 'Mejorar el servidor' }).click();
  await expect(page.getByRole('dialog', { name: 'Mejorar el servidor' })).toBeVisible();
});

test('with Pro, the quality is changed while sharing, without picking the screen again', async ({
  page,
}) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env: the plan is a real one.');
  test.setTimeout(60_000);
  const { ana, server } = await accountWithServer();
  const ctx = await apiRequest.newContext();
  await callApi(ctx, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  await subscribeForTest({ userId: ana.id, product: 'pro' });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(page.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 20_000,
  });

  // It starts at the best Pro allows (1440p at 60 fps since 0.0.18), with no padlock, and it's
  // lowered to 720p at once.
  await page.getByRole('button', { name: 'Calidad de tu pantalla' }).click();
  await expect(
    page.getByRole('menuitem', { name: /1440p a 60 fps/ }).getByLabel('En uso'),
  ).toBeVisible();
  await expect(page.getByRole('menu').getByLabel('Necesita mejorar')).toHaveCount(0);
  await screenshot(page, 'quality-picker-pro');
  await page.getByRole('menuitem', { name: /720p a 30 fps/ }).click();
  await page.getByRole('button', { name: 'Calidad de tu pantalla' }).click();
  await expect(
    page.getByRole('menuitem', { name: /720p a 30 fps/ }).getByLabel('En uso'),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('No se ha podido cambiar la calidad')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible();
});

/**
 * Noise suppression is RNNoise for everyone and isn't any plan's perk (docs/05, docs/06):
 * neither do the plans advertise it nor does Settings › Voice offer upgrading for it.
 */
test('noise suppression: RNNoise with and without a plan, without offering an upgrade for it', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { ana, server } = await accountWithServer();
  const ctx = await apiRequest.newContext();
  await callApi(ctx, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);

  // The plans don't advertise it.
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  const settings = page.getByRole('dialog');
  await expect(settings.getByRole('region', { name: 'Plus' })).toContainText('Insignia');
  await expect(settings).not.toContainText(/Supresión de ruido|Krisp/);

  // Without a plan: the switch and nothing leading to an upgrade.
  await page.getByRole('tab', { name: 'Voz' }).click();
  const noise = settings.locator('[data-setting="noise"]');
  await expect(noise).toContainText('RNNoise');
  await expect(noise.getByRole('switch', { name: 'Supresión de ruido' })).toBeChecked();
  await expect(noise.getByRole('button')).toHaveCount(0);

  // With Plus, the same (a real one in Stripe's test mode, if there's a key).
  if (!hasStripeTestKey()) return;
  await subscribeForTest({ userId: ana.id, product: 'plus' });
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  await expect(settings).toContainText('Tu plan: Plus');
  await page.getByRole('tab', { name: 'Voz' }).click();
  await expect(noise).toContainText('RNNoise');
  await expect(settings).not.toContainText('Krisp');
  await page.keyboard.press('Escape');

  // In the call, RNNoise on the track, with voice working.
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  const button = page.getByRole('button', { name: 'Supresión de ruido activada', exact: true });
  await expect(button).toHaveAttribute('data-suppression', 'rnnoise', { timeout: 10_000 });
});
