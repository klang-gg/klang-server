import { ADMIN_PANEL, totpCode, createStaffMember, sql, type StaffMember } from './utils/staff.js';
import {
  checkoutOpen,
  cleanUpStripe,
  completeThreeDSecure,
  forwardPurchase,
  hasStripeTestKey,
  payButton,
  payInCheckout,
  promotionCodeForTest,
  stripeApi,
  stripeCheckoutSession,
  stripeEvent,
  stripeId,
  stripeWebhook,
} from './utils/stripe.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, openOwnProfile, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The Overture Pass in the app (docs/06), with the test dates from the local `.env`: the
 * presale is running, so only accounts from before its date can buy.
 *
 * What paying does, for the API, is Stripe's signed `checkout.session.completed` of the pass
 * (0.0.29; before, Polar's `order.paid`), and that's what is sent: the pass is given from the
 * event itself, without asking Stripe. The rest is the real app: the card to buy, the owner's
 * view, the badge, the lifetime Tier 1 and a code redeemed by link.
 *
 * The last test pays for real in Stripe's test mode, inside Klang's payment dialog, and only
 * runs with `STRIPE_LIVE_TEST=1` while the pass is on sale.
 */

/** The pass paid in Stripe's Checkout, signed as Stripe would send it. */
async function passPaid(userId: string): Promise<void> {
  const status = await stripeWebhook(
    stripeEvent(
      'checkout.session.completed',
      stripeCheckoutSession({
        customer: stripeId('cus'),
        mode: 'payment',
        amountTotal: 24_900,
        currency: 'usd',
        metadata: { userId, product: 'overture' },
      }),
    ),
  );
  expect(status).toBe(200);
}

test.afterAll(async () => {
  await cleanUpStripe();
});

/** Buying requires a registered account. */
async function registered(context: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(context, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await context.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `ov${suffix}`,
      displayName: name,
      email: `ov${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(response.ok()).toBe(true);
  return user;
}

test("the Overture Pass: the card in presale, the owner's view, the Tier 1 and a code", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const anaCtx = await apiRequest.newContext();
  const ana = await registered(anaCtx, 'Ana');
  // The phase comes from the `.env` dates and today: with the presale still to come (or
  // without dates, as in CI, or closed) it isn't sold, and the card shows for nobody. From
  // the payment on (the webhook) it works in any phase.
  const { phase } = (await (await fetch(`${API}/api/v1/overture`)).json()) as { phase: string };
  const onSale = phase === 'presale' || phase === 'public';
  if (!onSale) {
    test.info().annotations.push({
      type: 'phase',
      description: `The pass is in «${phase}» with the .env dates: the purchase card doesn't show and its content isn't tested.`,
    });
  }

  await test.step("a new account doesn't buy in presale (if it is presale)", async () => {
    await signIn(page, ana);
    await page.goto('/overture');
    await expect(page.getByRole('heading', { name: 'Suscripción' })).toBeVisible();
    // With the `.env` dates in public sale (no presale), anyone buys.
    if (phase !== 'public') await expect(page.getByText(/^Overture Pass: /)).toBeHidden();
  });

  await test.step('one from before the presale does: price, what is left and its number', async () => {
    // The account, from before the presale date (the test `.env`: 1 October).
    sql(`update users set created_at = '2026-09-01' where id = ${ana.id}`);
    await page.goto('/overture');
    const card = page.getByRole('region', { name: 'Overture Pass' });
    if (!onSale) {
      // Outside the sale, not for an account from before either.
      await expect(page.getByRole('heading', { name: 'Suscripción' })).toBeVisible();
      await expect(card).toBeHidden();
      return;
    }
    // With the space `Intl` puts between the number and the currency (non-breaking).
    await expect(card).toContainText(/Overture Pass: 249,00\sUS\$, una vez\./);
    // The sale's figures, only past 15 sold (@klang/shared, `canShowSalesFigures`).
    const { sold } = (await (await fetch(`${API}/api/v1/overture`)).json()) as {
      sold: number;
    };
    if (sold > 15) {
      await expect(card).toContainText(/Quedan \d+ de 500\./);
      await expect(card.getByText(/^Serás el #\d{3}\./)).toBeVisible();
    } else {
      await expect(card).not.toContainText(/Quedan/);
      await expect(card.getByText(/^Serás el/)).toBeHidden();
    }
    await expect(card.getByRole('button', { name: 'Consigue tu pase' })).toBeEnabled();
    // What it includes, on the landing's page, in the app's language, outside the app.
    const learnMore = card.getByRole('link', { name: 'Saber más' });
    await expect(learnMore).toHaveAttribute('href', /\/es\/overture\/$/);
    await expect(learnMore).toHaveAttribute('target', '_blank');
  });

  let number = '';
  await test.step('on paying the pass arrives, without reloading: number, badge and codes', async () => {
    await passPaid(ana.id);
    const title = page.getByRole('heading', { name: /^Eres Overture #\d{3}$/ });
    await expect(title).toBeVisible();
    number = /#\d{3}/.exec((await title.textContent()) ?? '')?.[0] ?? '';
    await expect(page.getByText('Con tu Overture Pass.')).toBeVisible();
    await expect(page.getByText(/^Overture Pass: /)).toBeHidden();
    await expect(page.getByText('Sin usar')).toHaveCount(3);
    await expect(page.getByLabel('Enseñar tu número en el perfil')).toBeChecked();
    await expect(page.getByLabel('Aparecer en la página de fundadores')).not.toBeChecked();
  });

  await test.step('the lifetime Tier 1: the server says so', async () => {
    const server = (await (
      await anaCtx.post(`${API}/api/v1/guilds`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: { name: 'Fundadores' },
      })
    ).json()) as { id: string };
    // The radio is checked when the API answers, not on clicking it: its row is clicked.
    await page
      .locator('[data-setting="overture-server"] label')
      .filter({ hasText: 'Fundadores' })
      .click();
    // First, the notice: until when it can't be moved.
    const notice = page.getByRole('dialog', { name: '¿Dar el Tier 1 a Fundadores?' });
    await expect(notice).toContainText(/No podrás llevarlo a otro servidor hasta el /);
    await notice.getByRole('button', { name: 'Darle el Tier 1' }).click();
    await expect(page.getByText(/Podrás moverlo de nuevo el /)).toBeVisible();

    await page.keyboard.press('Escape');
    await page.goto(`/servers/${server.id}`);
    const mark = page.getByRole('button', {
      name: new RegExp(`Ana le da a este servidor el Tier 1 \\(Overture ${number}\\)`),
    });
    await expect(mark).toBeVisible();
  });

  await test.step('the badge, on her profile', async () => {
    await openOwnProfile(page);
    await expect(page.getByLabel(`Overture ${number}`).first()).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('a code by link: a month of Plus, and Ana sees who used it', async () => {
    await page.goto('/settings/subscription');
    const code =
      (await page.locator('[data-setting="overture-codes"] code').first().textContent()) ?? '';
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);

    const luisCtx = await apiRequest.newContext();
    const luis = await registered(luisCtx, 'Luis');
    const luisPage = await (await browser.newContext()).newPage();
    await signIn(luisPage, luis);
    await luisPage.goto(`/gift/${code}`);
    await expect(luisPage.getByLabel('Código de regalo')).toHaveValue(code);
    await luisPage.getByRole('button', { name: 'Canjear' }).click();
    await expect(luisPage.getByText(/^Hecho\. Tienes Plus hasta el /)).toBeVisible();

    await expect(page.getByText('Lo ha usado Luis')).toBeVisible();
  });
});

async function openAdminPanel(page: Page, member: StaffMember): Promise<void> {
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(member.email);
  await page.getByLabel('Contraseña').fill(member.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Código de verificación').fill(totpCode(member.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('link', { name: 'Resumen' })).toBeVisible();
}

test('the admin panel: the counter, the passes and revoking one, which the person sees right away', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  const eva = await registered(ctx, 'Eva');
  await passPaid(eva.id);

  await signIn(page, eva);
  await page.goto('/settings/subscription');
  const title = page.getByRole('heading', { name: /^Eres Overture #\d{3}$/ });
  await expect(title).toBeVisible();
  const number = /#\d{3}/.exec((await title.textContent()) ?? '')?.[0] ?? '';

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, admin);
  await panel.getByRole('link', { name: 'Overture Pass' }).click();
  await expect(panel.getByRole('heading', { name: 'Overture Pass' })).toBeVisible();
  await expect(panel.getByText('Preventa', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText(/^\d+ de 500$/)).toBeVisible();

  const row = panel.getByRole('listitem').filter({ hasText: number });
  await expect(row.getByText('Vivo')).toBeVisible();
  await row.getByRole('button', { name: 'Revocar' }).click();
  await panel.getByRole('dialog').getByRole('textbox').fill('Prueba de revocar desde el panel.');
  await panel.getByRole('button', { name: 'Revocar el pase' }).click();
  await expect(row.getByText('Revocado (el equipo)')).toBeVisible();

  // Eva sees it without reloading: she's no longer Overture and goes back to Free.
  await expect(title).toBeHidden();
  await expect(page.getByText('Tu plan:')).toContainText('Gratis');
});

test('buying the pass in Stripe’s form, inside Klang, with 3-D Secure', async ({ page }) => {
  test.skip(
    process.env['STRIPE_LIVE_TEST'] !== '1' || !hasStripeTestKey(),
    'Only with STRIPE_LIVE_TEST=1: it buys on Stripe.',
  );
  test.setTimeout(180_000);
  const { phase } = (await (await fetch(`${API}/api/v1/overture`)).json()) as { phase: string };
  test.skip(phase !== 'presale' && phase !== 'public', `The pass isn't on sale («${phase}»).`);
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx, 'Ana');
  // From before the presale date, so she can buy in either phase.
  sql(`update users set created_at = '2026-09-01' where id = ${ana.id}`);
  await signIn(page, ana);
  await page.goto('/settings/subscription');
  await page.getByRole('button', { name: 'Consigue tu pase' }).click();
  const payment = page.getByRole('dialog', { name: 'Consigue tu pase' });
  await expect(payment).toContainText('El pago lo gestiona Stripe');
  // Klang's summary (the number you'd get) and a button with the price.
  await expect(payment.locator('[data-checkout-summary]')).toContainText(/Serás el #\d{3}\./);
  await expect(payButton(page)).toHaveText(/^Pagar \S/, { timeout: 45_000 });
  await payInCheckout(page, '4000 0027 6000 3184');
  await completeThreeDSecure(page);
  // Paid: the dialog goes (Stripe confirmed it).
  await expect(checkoutOpen(page)).toHaveCount(0, { timeout: 60_000 });
  const customer = sql(
    `select stripe_customer_id from billing_customers where user_id = ${ana.id}`,
  );
  await forwardPurchase(customer, 'pass');
  await expect(page.getByRole('heading', { name: /^Eres Overture #\d{3}$/ })).toBeVisible({
    timeout: 30_000,
  });
  // A pass paid by card is refunded by the staff from the panel; here it's left as it is, and
  // the customer (with its payment) is deleted at the end.
});

test('the pass with a discount code: paid less, and the pass keeps what was paid (0.0.30)', async ({
  page,
}) => {
  test.skip(
    process.env['STRIPE_LIVE_TEST'] !== '1' || !hasStripeTestKey(),
    'Only with STRIPE_LIVE_TEST=1: it buys on Stripe.',
  );
  test.setTimeout(180_000);
  const { phase } = (await (await fetch(`${API}/api/v1/overture`)).json()) as { phase: string };
  test.skip(phase !== 'presale' && phase !== 'public', `The pass isn't on sale («${phase}»).`);
  const { code } = await promotionCodeForTest({ percentOff: 10, duration: 'once' });
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx, 'Ana');
  sql(`update users set created_at = '2026-09-01' where id = ${ana.id}`);
  await signIn(page, ana);
  await page.goto('/settings/subscription');
  await page.getByRole('button', { name: 'Consigue tu pase' }).click();
  const payment = page.getByRole('dialog', { name: 'Consigue tu pase' });
  await expect(payButton(page)).toHaveText(/^Pagar \S/, { timeout: 45_000 });
  const full = (await payButton(page).textContent()) ?? '';
  await payment.getByRole('button', { name: '¿Tienes un código?' }).click();
  await payment.getByLabel('Código de descuento').fill(code);
  await payment.getByRole('button', { name: 'Aplicar' }).click();
  // One payment: no duration, and the button says the new price.
  const line = payment.locator('[data-checkout-discount]');
  await expect(line).toContainText(code);
  await expect(payButton(page)).not.toHaveText(full);
  await payInCheckout(page);
  await expect(checkoutOpen(page)).toHaveCount(0, { timeout: 60_000 });
  const customer = sql(
    `select stripe_customer_id from billing_customers where user_id = ${ana.id}`,
  );
  await forwardPurchase(customer, 'pass');
  await expect(page.getByRole('heading', { name: /^Eres Overture #\d{3}$/ })).toBeVisible({
    timeout: 30_000,
  });
  // The pass keeps what was paid (what a refund goes by), and its invoice the discount.
  const invoices = await stripeApi<{
    data: { amount_paid: number; total_discount_amounts: { amount: number }[] }[];
  }>('GET', '/invoices', { customer, limit: 1 });
  const invoice = invoices.data[0];
  expect(invoice?.total_discount_amounts[0]?.amount).toBeGreaterThan(0);
  expect(sql(`select amount from overture_passes where user_id = ${ana.id}`)).toBe(
    String(invoice?.amount_paid),
  );
});
