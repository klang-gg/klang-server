import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Asking to join the bots beta (Klang 0.0.25, U15; docs/02, `bot_beta_requests`):
 * someone outside the beta is told to confirm their email first; then asks from `/developers`
 * with the form (the text, a link that has to be http or https, and the consent); the screen says
 * it's sent and pending; an admin approves it from the panel's Requests tab; the person
 * hears it in their inbox and the screen turns into the portal, live. A rejection shows its
 * reason and from when they can ask again.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots of each screen.
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];
const PASSWORD = 'una-contraseña-larga';
const TEXT = 'Un bot que avisa en nuestro servidor cuando sale un parche nuevo del juego.';

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SCREENSHOTS}/${name}.png` });
}

/** A registered account, its email not yet confirmed. */
async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claimed = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `pide${suffix}`,
      displayName: name,
      email: `pide${suffix}@ejemplo.com`,
      password: PASSWORD,
    },
  });
  expect(claimed.ok()).toBe(true);
  return { ...user, username: `pide${suffix}` };
}

function verifyEmail(user: TestUser): void {
  sql(`UPDATE users SET email_verified = true WHERE id = ${user.id};`);
}

const bell = (page: Page) => page.getByRole('button', { name: /^Bandeja de entrada/ });
const inbox = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });

test('asking to join the bots beta: the form, the panel’s approval and the portal, live', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx, 'Ana Pide');
  await signIn(page, ana);

  await test.step('without a confirmed email, it says so instead of the button', async () => {
    await page.goto('/developers');
    const closed = page.locator('[data-developers-closed]');
    await expect(closed).toContainText('Los bots están en beta cerrada');
    await expect(closed).toContainText('Para pedir acceso, confirma antes tu correo.');
    await expect(closed.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);
  });

  verifyEmail(ana);
  // The current user is read once per load: a new one sees the confirmed email.
  await page.reload();

  await test.step('the form checks the text and the link, and asks for the consent', async () => {
    const closed = page.locator('[data-developers-closed]');
    await screenshot(page, 'web-1-cerrada');
    await closed.getByRole('button', { name: 'Solicitar acceso' }).click();
    const dialog = page.getByRole('dialog', { name: 'Solicitar acceso a la beta' });
    const send = dialog.getByRole('button', { name: 'Enviar solicitud' });
    await expect(send).toBeDisabled();

    await dialog.getByLabel('Qué quieres construir').fill('Un bot.');
    await dialog.getByLabel('Enlace (opcional)').focus();
    await expect(dialog.getByText('Cuéntanos un poco más: al menos 20 caracteres.')).toBeVisible();
    await dialog.getByLabel('Qué quieres construir').fill(TEXT);

    await dialog.getByLabel('Enlace (opcional)').fill('javascript:alert(1)');
    await dialog.getByLabel('Qué quieres construir').focus();
    await expect(
      dialog.getByText('Tiene que ser un enlace que empiece por http:// o https://.'),
    ).toBeVisible();
    await dialog.getByLabel('Enlace (opcional)').fill('https://github.com/ana/parches-bot');

    await expect(dialog).toContainText(`me escriba a ${ana.username}@ejemplo.com`);
    await expect(send).toBeDisabled();
    await dialog.locator('[data-beta-request-consent]').check();
    await expect(send).toBeEnabled();
    await screenshot(page, 'web-2-formulario');
    await send.click();
    await expect(dialog).toBeHidden();
  });

  await test.step('sent: the date and that it’s pending, also after a reload', async () => {
    const status = page.locator('[data-beta-request-status]');
    await expect(status).toContainText(/Solicitud enviada el .+ · pendiente/);
    await expect(page.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);
    await screenshot(page, 'web-3-enviada');
    await page.reload();
    await expect(page.locator('[data-beta-request-status]')).toContainText('· pendiente');
    expect(
      sql(`SELECT status || ' ' || link FROM bot_beta_requests WHERE user_id = ${ana.id};`),
    ).toBe('pending https://github.com/ana/parches-bot');
  });

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, admin);

  await test.step('the panel’s Requests tab shows it, and an admin approves it', async () => {
    await panel.goto(`${ADMIN_PANEL}/developers`);
    await panel.getByRole('tab', { name: 'Solicitudes' }).click();
    await expect(panel).toHaveURL(/\/developers\?view=requests$/);
    const id = sql(`SELECT id FROM bot_beta_requests WHERE user_id = ${ana.id};`);
    const row = panel.locator(`[data-bot-beta-request="${id}"]`);
    await expect(row).toContainText('Ana Pide');
    await expect(row).toContainText(`@${ana.username}`);
    await expect(row).toContainText(TEXT);
    await expect(row.getByRole('link', { name: 'github.com/ana/parches-bot' })).toHaveAttribute(
      'href',
      'https://github.com/ana/parches-bot',
    );
    await screenshot(panel, 'panel-1-solicitudes');
    await row.getByRole('button', { name: 'Aprobar' }).click();
    await expect(panel.getByRole('status')).toContainText('Ana Pide está en la beta');
    await expect(row).toHaveCount(0);
    await screenshot(panel, 'panel-2-aprobada');
    await panel.getByRole('tab', { name: 'Cuentas' }).click();
    await expect(panel.locator(`[data-bot-developer="${ana.id}"]`)).toContainText(TEXT);
  });

  await test.step('the person hears it in the inbox and sees the portal, without reloading', async () => {
    await expect(page.getByRole('heading', { name: 'Crea tu primera aplicación' })).toBeVisible();
    await bell(page).click();
    await expect(inbox(page)).toContainText('Ya estás en la beta de bots');
    await screenshot(page, 'web-4-aprobada-bandeja');
    await inbox(page).getByText('Ya estás en la beta de bots').click();
    await expect(page).toHaveURL(/\/developers$/);
  });
});

test('a rejected request shows its reason and from when to ask again', async ({ page }) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luis = await registered(ctx, 'Luis Pide');
  verifyEmail(luis);
  const asked = await ctx.post(`${API}/api/v1/users/@me/developer/requests`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { text: TEXT, contactConsent: true },
  });
  expect(asked.status()).toBe(201);
  const { id } = (await asked.json()) as { id: string };
  // Rejected by the staff (the panel's route is covered above and in the API's tests).
  sql(
    `UPDATE bot_beta_requests SET status = 'rejected', decided_at = now(), reason = 'Cuéntanos más de lo que hará el bot.' WHERE id = ${id};`,
  );

  await signIn(page, luis);
  await page.goto('/developers');
  const status = page.locator('[data-beta-request-status]');
  await expect(status).toContainText('Esta vez no hemos podido darte acceso');
  await expect(status).toContainText('Cuéntanos más de lo que hará el bot.');
  await expect(status).toContainText(/Puedes volver a pedirlo a partir del .+\./);
  await expect(page.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);
  await screenshot(page, 'web-5-rechazada');
});

/**
 * Settings › Developers is there for everyone since 0.0.26: in light and dark, at desktop and
 * phone width, for the user to approve (only with `E2E_CAPTURAS`).
 */
async function screenshotEveryWay(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  const base = await page.evaluate(() => document.documentElement.dataset['theme'] ?? 'dark');
  for (const [width, height, form] of [
    [1280, 800, 'escritorio'],
    [390, 844, 'movil'],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark'] as const) {
      // The theme's base, as Settings › Appearance sets it (lib/appearance.ts).
      await page.evaluate((value) => {
        document.documentElement.dataset['theme'] = value;
      }, theme);
      await screenshot(page, `${name}-${form}-${theme === 'light' ? 'claro' : 'oscuro'}`);
    }
  }
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, base);
  await page.setViewportSize(size);
}

test('outside the beta, Settings › Developers says what bots are and asks to join from there', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const eva = await registered(ctx, 'Eva Pide');
  verifyEmail(eva);
  await signIn(page, eva);

  const settings = page.getByRole('dialog');
  const section = settings.locator('[data-developers-closed]');

  await test.step('the section is in the menu, with what bots are and the docs', async () => {
    await page.goto('/settings/profile');
    await settings.getByRole('tab', { name: 'Desarrolladores' }).click();
    await expect(section).toContainText('Los bots son cuentas automáticas');
    await expect(section).toContainText('Los bots están en beta cerrada');
    await expect(
      section.getByRole('link', { name: 'Leer la documentación de bots' }),
    ).toHaveAttribute('href', 'https://docs.klang.gg/bots/');
    // Nothing of the portal: that's for the beta.
    await expect(settings.getByRole('button', { name: 'Abrir el portal' })).toHaveCount(0);
    await screenshotEveryWay(page, 'ajustes-1-fuera');
  });

  await test.step('the request is the one of /developers, and it says it’s pending', async () => {
    await section.getByRole('button', { name: 'Solicitar acceso' }).click();
    const dialog = page.getByRole('dialog', { name: 'Solicitar acceso a la beta' });
    await dialog.getByLabel('Qué quieres construir').fill(TEXT);
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Enviar solicitud' }).click();
    await expect(dialog).toBeHidden();
    await expect(section.locator('[data-beta-request-status]')).toContainText(
      /Solicitud enviada el .+ · pendiente/,
    );
    await expect(section.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);
    await screenshotEveryWay(page, 'ajustes-2-pendiente');
    expect(sql(`SELECT status FROM bot_beta_requests WHERE user_id = ${eva.id};`)).toBe('pending');

    await page.goto('/developers');
    await expect(page.locator('[data-beta-request-status]')).toContainText('· pendiente');
  });
});

test('Settings › Developers, for a guest and after a rejection, says the same as /developers', async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const guest = await createUser(ctx, 'Invitada');
  await signIn(page, guest);
  await page.goto('/settings/developers');
  const section = page.getByRole('dialog').locator('[data-developers-closed]');
  await expect(section).toContainText(
    'Para pedir acceso necesitas una cuenta registrada, con el correo confirmado.',
  );
  await expect(section.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);

  // Another request context: the guest's session would get in the way of signing up again.
  const luisCtx = await apiRequest.newContext();
  const luis = await registered(luisCtx, 'Luis Vuelve');
  verifyEmail(luis);
  const asked = await luisCtx.post(`${API}/api/v1/users/@me/developer/requests`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { text: TEXT, contactConsent: true },
  });
  expect(asked.status()).toBe(201);
  const { id } = (await asked.json()) as { id: string };
  sql(
    `UPDATE bot_beta_requests SET status = 'rejected', decided_at = now(), reason = 'Cuéntanos más.' WHERE id = ${id};`,
  );
  await page.context().clearCookies();
  await signIn(page, luis);
  await page.goto('/settings/developers');
  const status = page.getByRole('dialog').locator('[data-beta-request-status]');
  await expect(status).toContainText('Esta vez no hemos podido darte acceso');
  await expect(status).toContainText('Cuéntanos más.');
  await screenshotEveryWay(page, 'ajustes-3-rechazada');
});
