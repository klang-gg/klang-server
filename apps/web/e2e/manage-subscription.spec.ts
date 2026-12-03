import { sql } from './utils/staff.js';
import {
  cleanUpStripe,
  forwardPurchase,
  hasStripeTestKey,
  payInCheckout,
  subscribeForTest,
} from './utils/stripe.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Managing what's paid from Klang (docs/06, changing plans).
 *
 * The first two run with a Stripe test key in `.env`: the plans are real subscriptions of
 * Stripe's test mode (the API reads each one again from Stripe when its webhook arrives), and
 * the tests check that each change says beforehand what happens, when and how much. They don't
 * confirm anything.
 *
 * The third pays for real in Stripe's test mode and doesn't run unless asked:
 *
 *   STRIPE_LIVE_TEST=1 pnpm --filter @klang/web test:e2e manage-subscription
 *
 * It pays Plus with the test card in the payment dialog and does, from the screen, everything
 * else: upgrade to Pro, schedule the downgrade, undo it, cancel and resume (with the management
 * on Stripe, 0.0.29 U3). Without the Stripe CLI, the purchase's webhook is forwarded by the test.
 */

test.afterAll(async () => {
  await cleanUpStripe();
});

async function registeredAccount(): Promise<TestUser> {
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
  return ana;
}

async function openSubscription(page: Page) {
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  return page.getByRole('dialog', { name: 'Ajustes' });
}

test('each change says beforehand what happens, when and how much', async ({ page }) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env: the plans are real ones.');
  test.setTimeout(90_000);
  const ana = await registeredAccount();
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Los del jueves' },
  });
  const guildId = ((await created.json()) as { id: string }).id;
  await subscribeForTest({ userId: ana.id, product: 'pro' });
  await subscribeForTest({ userId: ana.id, product: 'tier1', guildId });

  await signIn(page, ana);
  const settings = await openSubscription(page);
  await expect(settings).toContainText('Tu plan: Pro');
  await expect(settings).toContainText('Se renueva el');
  await expect(settings.getByRole('region', { name: 'Pro' })).toContainText('Tu plan');

  // Downgrading waits for the renewal, and says so.
  await settings.getByRole('button', { name: 'Cambiar a Plus' }).click();
  const downgrade = page.getByRole('dialog', {
    name: '¿Pasar a Plus mensual en la renovación?',
  });
  await expect(downgrade).toContainText('Sigues con Pro mensual hasta el');
  await expect(downgrade).toContainText('no se devuelve nada');
  await expect(downgrade.getByRole('button', { name: 'Programar el cambio' })).toBeVisible();
  await downgrade.getByRole('button', { name: 'Cancelar', exact: true }).click();

  // Switching to yearly is immediate, with what's charged.
  await settings.getByText('Anual, 2 meses gratis').click();
  await settings.getByRole('button', { name: 'Pasar a anual' }).click();
  const yearly = page.getByRole('dialog', { name: '¿Pasar a Pro anual?' });
  await expect(yearly).toContainText('Empieza hoy un año de Pro');
  await expect(yearly).toContainText(/unos \d+,\d{2}\sUS\$/);
  // What Stripe charges, taxes inside the price (0.0.29: the same calculation).
  await expect(yearly).toContainText('Es lo que cobra Stripe, con los impuestos incluidos');
  await yearly.getByRole('button', { name: 'Cancelar', exact: true }).click();

  // Cancel: the button for not doing it isn't also called "Cancel".
  await settings.getByRole('button', { name: 'Cancelar la renovación' }).click();
  const cancel = page.getByRole('dialog', { name: '¿Cancelar la renovación?' });
  await expect(cancel).toContainText('Sigues con Pro hasta el');
  await expect(cancel.getByRole('button', { name: 'Seguir con Pro' })).toBeVisible();
  await cancel.getByRole('button', { name: 'Seguir con Pro' }).click();

  // The server's tier, with its "Manage".
  await settings.getByRole('button', { name: 'Tu mejora de Los del jueves' }).click();
  const tier = page.getByRole('dialog', { name: 'Tu mejora de Los del jueves' });
  await expect(tier.getByRole('region', { name: 'Tier 1' })).toContainText('Tu plan');
  await tier.getByRole('button', { name: 'Cambiar a Tier 2' }).click();
  await expect(page.getByRole('dialog', { name: '¿Pasar a Tier 2 mensual?' })).toContainText(
    'Hoy se cobra la diferencia',
  );
});

test('with yearly, upgrading the plan is also yearly', async ({ page }) => {
  test.skip(!hasStripeTestKey(), 'Needs a Stripe test key in .env: the plan is a real one.');
  const ana = await registeredAccount();
  await subscribeForTest({ userId: ana.id, product: 'plus', interval: 'year' });
  await signIn(page, ana);
  const settings = await openSubscription(page);
  await expect(settings).toContainText('una vez al año');
  await settings.getByText('Mensual', { exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Cambiar a Pro' })).toBeDisabled();
  await expect(settings).toContainText('Con el anual, se sube de plan también en anual.');
  await expect(settings.getByRole('button', { name: 'Pasar a mensual' })).toBeEnabled();
});

test('in Stripe: pay Plus and, from the screen, upgrade, downgrade, undo, cancel and resume', async ({
  page,
}) => {
  test.skip(
    process.env['STRIPE_LIVE_TEST'] !== '1' || !hasStripeTestKey(),
    'Only with STRIPE_LIVE_TEST=1: it goes against Stripe.',
  );
  test.setTimeout(240_000);
  const ana = await registeredAccount();
  await signIn(page, ana);
  const settings = await openSubscription(page);

  await settings.getByRole('button', { name: 'Mejorar a Plus' }).click();
  const payment = page.getByRole('dialog', { name: 'Mejorar a Plus' });
  await payInCheckout(page);
  await expect(payment).toBeHidden({ timeout: 60_000 });
  await forwardPurchase(
    sql(`select stripe_customer_id from billing_customers where user_id = ${ana.id}`),
    'subscription',
  );
  await expect(settings).toContainText('Tu plan: Plus', { timeout: 60_000 });

  // Upgrade: immediate, and celebrated like a purchase.
  await settings.getByRole('button', { name: 'Cambiar a Pro' }).click();
  await page.getByRole('button', { name: 'Pasar a Pro mensual' }).click();
  await expect(settings).toContainText('Tu plan: Pro', { timeout: 30_000 });
  await expect(page.locator('[data-celebration="confetti"]')).toBeAttached();

  // Downgrade: at renewal, and it's undone.
  await settings.getByRole('button', { name: 'Cambiar a Plus' }).click();
  await page.getByRole('button', { name: 'Programar el cambio' }).click();
  await expect(settings).toContainText('pasas a Plus mensual', { timeout: 30_000 });
  await expect(settings).toContainText('Tu plan: Pro');
  await settings.getByRole('button', { name: 'Deshacer el cambio' }).click();
  await expect(settings).toContainText('Se renueva el', { timeout: 30_000 });

  // Cancel and resume.
  await settings.getByRole('button', { name: 'Cancelar la renovación' }).click();
  await page
    .getByRole('dialog', { name: '¿Cancelar la renovación?' })
    .getByRole('button', { name: 'Cancelar la renovación' })
    .click();
  await expect(settings).toContainText('termina el', { timeout: 30_000 });
  await settings.getByRole('button', { name: 'Reanudar la renovación' }).click();
  await expect(settings).toContainText('Se renueva el', { timeout: 30_000 });
});
