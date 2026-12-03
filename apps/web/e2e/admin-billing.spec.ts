import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { generate } from '@klang/shared';

import { ADMIN_PANEL, totpCode, createStaffMember, sql, type StaffMember } from './utils/staff.js';
import { stackOrigin, stripeEvent, stripeWebhook } from './utils/stripe.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, openSettings, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Billing in the staff admin panel (admins only): gifting a plan to a person or a tier to a
 * server from their page, the person seeing it right away in Settings without reloading (it
 * arrives through the gateway), removing it, and it staying in the staff log. A moderator
 * sees none of this.
 *
 * What was charged through Polar (before 0.0.29) is shown as history, without actions. What
 * goes against Stripe (a refund with a credit note, revoking) runs for real against Stripe's
 * test mode with `STRIPE_LIVE_TEST=1` and the stack's `sk_test_…` key; its permissions and its
 * log are in apps/api/src/admin-billing.test.ts.
 */

async function openAdminPanel(page: Page, member: StaffMember): Promise<void> {
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(member.email);
  await page.getByLabel('Contraseña').fill(member.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Código de verificación').fill(totpCode(member.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('link', { name: 'Resumen' })).toBeVisible();
}

/** A registered account (nothing is gifted to an anonymous one) with a server of its own. */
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
    data: { name: `Regalado ${suffix}` },
  });
  return { ana, server: (await created.json()) as { id: string; name: string } };
}

test('an admin gifts Pro, the person sees it right away and removing it reverts it', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana } = await accountWithServer();

  // Ana has Settings › Subscription open: whatever happens in the admin panel must reach her
  // on its own.
  await signIn(page, ana);
  await page.goto('/messages');
  await openSettings(page);
  await page.getByRole('tab', { name: 'Suscripción' }).click();
  await expect(page.getByText('Tu plan:')).toContainText('Gratis');
  await page.evaluate(() => {
    (window as unknown as { notReloaded: boolean }).notReloaded = true;
  });

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, admin);
  await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
  await panel.getByRole('tab', { name: 'Cobro' }).click();
  await expect(panel.getByText('Plan:')).toContainText('Gratis');
  await expect(panel.getByText('No ha pagado nada.')).toBeVisible();

  await panel.getByRole('button', { name: 'Dar un plan' }).click();
  const give = panel.getByRole('dialog', { name: 'Dar un plan a Ana' });
  await give.getByText('Pro', { exact: true }).click();
  await give.getByRole('button', { name: '3 meses' }).click();
  await expect(give.getByText(/^Caduca el /)).toBeVisible();
  await give.getByLabel(/Motivo/).fill('Compensación por la caída del martes');
  await give.getByRole('button', { name: 'Dar Pro' }).click();
  await expect(give).toBeHidden();
  await expect(panel.getByText('Plan:')).toContainText('Pro');
  await expect(panel.getByText('En vigor')).toBeVisible();
  await expect(panel.getByText('Compensación por la caída del martes')).toBeVisible();

  // On Ana's web, without reloading: her plan and where it comes from.
  await expect(page.getByText(/Tienes Pro, regalo del equipo de Klang hasta el/)).toBeVisible({
    timeout: 5000,
  });
  await expect(page.getByText('Tu plan:')).toContainText('Pro');
  // A gifted Pro doesn't come with the included Tier 1.
  await expect(page.getByText('Tu Tier 1 incluido')).toHaveCount(0);

  // Remove it.
  await panel.getByRole('button', { name: 'Quitar', exact: true }).click();
  const remove = panel.getByRole('dialog', { name: 'Quitar el regalo' });
  await remove.getByLabel(/Motivo/).fill('Se dio por error');
  await remove.getByRole('button', { name: 'Quitar el regalo' }).click();
  await expect(remove).toBeHidden();
  await expect(panel.getByText('Quitado')).toBeVisible();
  await expect(page.getByText('Tu plan:')).toContainText('Gratis', { timeout: 5000 });
  await expect(page.getByText(/Tienes Pro/)).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded),
  ).toBe(true);

  // Everything stays in the staff log.
  await panel.getByRole('link', { name: 'Registro del equipo' }).click();
  await expect(panel.locator('[data-audit-row]').getByText('Regaló un plan').first()).toBeVisible();
  await expect(
    panel.locator('[data-audit-row]').getByText('Quitó un plan regalado').first(),
  ).toBeVisible();
  await expect(
    panel.locator('[data-audit-row]').getByText('Miró datos de cobro').first(),
  ).toBeVisible();
});

test('a tier gifted to a server shows on its page and in the gifts list', async ({ browser }) => {
  test.setTimeout(90_000);
  const { server } = await accountWithServer();
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, admin);

  await panel.goto(`${ADMIN_PANEL}/servers/${server.id}`);
  const billing = panel
    .locator('section')
    .filter({ has: panel.getByRole('heading', { name: 'Cobro', exact: true }) });
  await expect(billing.getByText('Plan gratis.')).toBeVisible();
  await billing.getByRole('button', { name: 'Dar un tier' }).click();
  const give = panel.getByRole('dialog', { name: `Dar un tier a ${server.name}` });
  await give.getByText('Tier 2', { exact: true }).click();
  await give.getByRole('button', { name: 'Sin fin' }).click();
  await give.getByLabel(/Motivo/).fill('Servidor de un creador');
  await give.getByRole('button', { name: 'Dar Tier 2' }).click();
  await expect(give).toBeHidden();
  await expect(billing.getByText(/Tier 2, sin fecha de fin/)).toBeVisible();

  // In the list of active gifts, linked to the server.
  await panel.getByRole('link', { name: 'Suscripciones' }).click();
  await panel.getByRole('tab', { name: 'Regalos del equipo' }).click();
  await expect(panel.getByRole('link', { name: server.name })).toBeVisible();
});

test("a moderator doesn't see billing: not the section, nor the tab, nor the screen", async ({
  browser,
}) => {
  const { ana } = await accountWithServer();
  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, mod);
  await expect(panel.getByRole('link', { name: 'Suscripciones' })).toHaveCount(0);
  await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
  await expect(panel.getByRole('tab', { name: 'Moderación' })).toBeVisible();
  await expect(panel.getByRole('tab', { name: 'Cobro' })).toHaveCount(0);
  await panel.goto(`${ADMIN_PANEL}/subscriptions`);
  await expect(panel.getByRole('alert')).toBeVisible();
});

test('a Polar subscription is history: its tag, no actions, and its payments elsewhere', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana } = await accountWithServer();
  const id = generate().toString();
  const polarId = randomUUID();
  const end = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  sql(
    `insert into subscriptions (id, user_id, provider, provider_subscription_id, provider_customer_id, plan, status, amount, currency, recurring_interval, current_period_end, cancel_at_period_end) values (${id}, ${ana.id}, 'polar', '${polarId}', '${randomUUID()}', 'plus', 'canceled', 499, 'usd', 'month', '${end}', true)`,
  );
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, admin);

  await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
  await panel.getByRole('tab', { name: 'Cobro' }).click();
  await expect(panel.getByText('Polar (historial)')).toBeVisible();
  // Never paid through Stripe: no payments to show.
  await expect(panel.getByText('No ha pagado nada con Stripe.')).toBeVisible();

  await panel.goto(`${ADMIN_PANEL}/subscriptions/${id}`);
  await expect(panel.getByRole('heading', { name: 'Plus' })).toBeVisible();
  await expect(panel.getByText('Polar (historial)')).toBeVisible();
  await expect(panel.getByText(polarId)).toBeVisible();
  await expect(
    panel.getByText('Se pagó con Polar: sus pagos y facturas están en el panel de Polar, no aquí.'),
  ).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Revocar ya' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Cancelar al final del periodo' })).toHaveCount(0);
});

/** The stack's Stripe key, from the environment or the root `.env`: only a test one. */
function stripeTestKey(): string | null {
  let key = process.env['STRIPE_SECRET_KEY']?.trim();
  const file = new URL('../../../.env', import.meta.url);
  if (!key && existsSync(file)) {
    key = /^STRIPE_SECRET_KEY=(.*)$/m.exec(readFileSync(file, 'utf8'))?.[1]?.trim();
  }
  return key?.startsWith('sk_test_') ? key : null;
}

/** A call to Stripe's API in test mode, form-encoded as Stripe takes it. */
async function stripeCall<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  form: Record<string, string> = {},
): Promise<T> {
  const body = new URLSearchParams(form).toString();
  const query = method === 'GET' && body !== '' ? `?${body}` : '';
  const response = await fetch(`https://api.stripe.com/v1/${path}${query}`, {
    method,
    headers: {
      authorization: `Bearer ${stripeTestKey() ?? ''}`,
      'content-type': 'application/x-www-form-urlencoded',
      'stripe-version': '2026-11-18.endive',
    },
    ...(method === 'GET' ? {} : { body }),
  });
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: HTTP ${String(response.status)}`);
  return (await response.json()) as T;
}

test.describe('with Stripe’s test mode', () => {
  test.skip(
    process.env['STRIPE_LIVE_TEST'] !== '1' || stripeTestKey() === null,
    'Needs STRIPE_LIVE_TEST=1 and a sk_test_ key in the stack.',
  );

  test('a real payment: refunded in part with a credit note from the panel, then revoked', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const { ana } = await accountWithServer();
    // Paid with a discount code (0.0.30): the panel says which and how much.
    const coupon = await stripeCall<{ id: string }>('POST', 'coupons', {
      percent_off: '10',
      duration: 'forever',
      name: 'Klang e2e',
    });
    const code = `E2EADMIN${Date.now().toString(36).toUpperCase()}`;
    const promotion = await stripeCall<{ id: string }>('POST', 'promotion_codes', {
      'promotion[type]': 'coupon',
      'promotion[coupon]': coupon.id,
      code,
    });
    const customer = await stripeCall<{ id: string }>('POST', 'customers', {
      email: `e2e-${ana.id}@example.com`,
      payment_method: 'pm_card_visa',
      'invoice_settings[default_payment_method]': 'pm_card_visa',
      'address[country]': 'ES',
      'address[postal_code]': '28001',
      'metadata[userId]': ana.id,
      'metadata[test]': 'klang-e2e-admin-billing',
    });
    try {
      sql(
        `insert into billing_customers (user_id, stripe_customer_id) values (${ana.id}, '${customer.id}')`,
      );
      const prices = await stripeCall<{ data: { id: string }[] }>('GET', 'prices', {
        'lookup_keys[]': 'plus_month',
      });
      const subscription = await stripeCall<{ id: string }>('POST', 'subscriptions', {
        customer: customer.id,
        'items[0][price]': prices.data[0]?.id ?? '',
        'automatic_tax[enabled]': 'true',
        'discounts[0][promotion_code]': promotion.id,
        'metadata[userId]': ana.id,
        'metadata[product]': 'plus',
        // This stack's: another one listening to the same test account leaves it alone.
        'metadata[klang_origin]': stackOrigin() ?? '',
      });
      // The API reads it again from Stripe, as it does with any event.
      const event = stripeEvent('customer.subscription.created', {
        id: subscription.id,
        object: 'subscription',
      });
      expect(await stripeWebhook(event)).toBe(200);

      const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
      const panel = await (await browser.newContext()).newPage();
      await openAdminPanel(panel, admin);
      await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
      await panel.getByRole('tab', { name: 'Cobro' }).click();
      const payment = panel.locator('li').filter({ hasText: 'Klang Plus' });
      await expect(payment.getByText('Pagado')).toBeVisible({ timeout: 15_000 });
      await expect(payment.locator('[data-payment-discount]')).toHaveText(
        `Código de descuento ${code}: −0,50 €`,
      );
      await expect(payment.getByRole('link', { name: /^Factura / })).toHaveAttribute(
        'href',
        /^https:\/\//,
      );

      await payment.getByRole('button', { name: 'Reembolsar' }).click();
      const dialog = panel.getByRole('dialog', { name: 'Reembolsar un pago' });
      await expect(dialog.getByText(/nota de crédito/)).toBeVisible();
      await dialog.getByLabel('Importe en EUR').fill('1,50');
      await dialog.getByLabel(/Por qué/).fill('Cobro doble, lo pidió por correo');
      await dialog.getByRole('button', { name: /^Reembolsar 1,50/ }).click();
      await expect(dialog).toBeHidden({ timeout: 20_000 });
      await expect(payment.getByText('Reembolsado en parte')).toBeVisible();
      await expect(payment.getByText(/^Reembolso de 1,50/)).toBeVisible();

      // In Stripe: a credit note of 1.50 on its invoice, marked as the staff's.
      const notes = await stripeCall<{
        data: { total: number; metadata: Record<string, string> }[];
      }>('GET', 'credit_notes', { customer: customer.id });
      expect(notes.data.map((n) => n.total)).toEqual([150]);
      expect(notes.data[0]?.metadata['klang']).toBe('staff');

      // Revoked now: it ends at once in the panel, without another refund.
      await payment.getByRole('link', { name: 'Suscripción' }).click();
      await panel.getByRole('button', { name: 'Revocar ya' }).click();
      const revoke = panel.getByRole('dialog', { name: 'Revocar ya' });
      await revoke.getByLabel(/Motivo/).fill('Fraude: tarjeta robada');
      await revoke.getByRole('button', { name: 'Revocar ya' }).click();
      await expect(revoke).toBeHidden({ timeout: 20_000 });
      await expect(panel.getByText('Terminada').first()).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Revocar ya' })).toHaveCount(0);
    } finally {
      await stripeCall('DELETE', `customers/${customer.id}`);
      await stripeCall('POST', `promotion_codes/${promotion.id}`, { active: 'false' });
      await stripeCall('DELETE', `coupons/${coupon.id}`);
    }
  });

  test('an upgrade with a code: the code’s line in the proration, and the MRR without it (0.0.31)', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const { ana } = await accountWithServer();
    const coupon = await stripeCall<{ id: string }>('POST', 'coupons', {
      percent_off: '10',
      duration: 'forever',
      name: 'Klang e2e (upgrade)',
    });
    const code = `E2EUP${Date.now().toString(36).toUpperCase()}`;
    const promotion = await stripeCall<{ id: string }>('POST', 'promotion_codes', {
      'promotion[type]': 'coupon',
      'promotion[coupon]': coupon.id,
      code,
    });
    const customer = await stripeCall<{ id: string }>('POST', 'customers', {
      email: `e2e-up-${ana.id}@example.com`,
      payment_method: 'pm_card_visa',
      'invoice_settings[default_payment_method]': 'pm_card_visa',
      'metadata[userId]': ana.id,
      'metadata[test]': 'klang-e2e-admin-billing',
    });
    try {
      sql(
        `insert into billing_customers (user_id, stripe_customer_id) values (${ana.id}, '${customer.id}')`,
      );
      const prices = await stripeCall<{ data: { id: string; lookup_key: string }[] }>(
        'GET',
        'prices',
        { 'lookup_keys[0]': 'plus_month', 'lookup_keys[1]': 'pro_month' },
      );
      const priceOf = (key: string) => prices.data.find((p) => p.lookup_key === key)?.id ?? '';
      const subscription = await stripeCall<{ id: string; items: { data: { id: string }[] } }>(
        'POST',
        'subscriptions',
        {
          customer: customer.id,
          'items[0][price]': priceOf('plus_month'),
          currency: 'eur',
          'discounts[0][promotion_code]': promotion.id,
          'metadata[userId]': ana.id,
          'metadata[product]': 'plus',
          'metadata[klang_origin]': stackOrigin() ?? '',
        },
      );
      // Up to Pro now, as Klang does it: Stripe puts the 10 % inside the prorated lines.
      await stripeCall('POST', `subscriptions/${subscription.id}`, {
        'items[0][id]': subscription.items.data[0]?.id ?? '',
        'items[0][price]': priceOf('pro_month'),
        proration_behavior: 'always_invoice',
        payment_behavior: 'error_if_incomplete',
        'metadata[product]': 'pro',
      });
      const event = stripeEvent('customer.subscription.updated', {
        id: subscription.id,
        object: 'subscription',
      });
      expect(await stripeWebhook(event)).toBe(200);

      const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
      const panel = await (await browser.newContext()).newPage();
      await openAdminPanel(panel, admin);
      await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
      await panel.getByRole('tab', { name: 'Cobro' }).click();
      // The upgrade's payment (its invoice's first line gives back the unused Plus): 5.00 at
      // list price, 4.50 charged.
      const upgrade = panel.locator('li').filter({ hasText: /Unused time/ });
      await expect(upgrade.getByText('Pagado')).toBeVisible({ timeout: 15_000 });
      await expect(upgrade.locator('[data-payment-discount]')).toHaveText(
        `Código de descuento ${code}, en el prorrateo: −0,50 €`,
      );

      // The business page: the MRR without what the codes take off.
      await panel.goto(`${ADMIN_PANEL}/business`);
      await expect(panel.locator('[data-metric-note]')).toContainText('Descuentos ya restados');
    } finally {
      await stripeCall('DELETE', `customers/${customer.id}`);
      await stripeCall('POST', `promotion_codes/${promotion.id}`, { active: 'false' });
      await stripeCall('DELETE', `coupons/${coupon.id}`);
      sql(`delete from subscriptions where user_id = ${ana.id}`);
    }
  });
});
