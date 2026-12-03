import { ApplicationFlag, DEVELOPER_TERMS_VERSION, generate, toCompatId } from '@klang/shared';

import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Verifying a bot (Klang 0.0.28, D.10): its owner asks from the portal's Verification tab (what's
 * missing first, then the form), an admin approves it from the panel's queue, and the owner hears
 * it in the inbox and sees it verified, with the check in the Bot tag; a rejection shows its
 * reason and note, and the form to ask again.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots of each screen (the portal in
 * light and dark, at desktop and phone width; the panel at desktop).
 *
 * And past 100 servers (Klang 0.0.30): the install of the 101st turns off the intent the team
 * hasn't reviewed, the inbox says so, the Bot tab marks it, and the owner asks for its review
 * alone, which an admin approves from the queue.
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];
const PASSWORD = 'una-contraseña-larga';
const PRIVACY = 'https://dados.example/privacidad';
const TERMS = 'https://dados.example/terminos';
const REASON = 'Responde a comandos escritos con un prefijo, como !dado 2d6.';
const MEMBERS_LIMITED = ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED;
const CONTENT = ApplicationFlag.GATEWAY_MESSAGE_CONTENT;

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SCREENSHOTS}/${name}.png`, fullPage: true });
}

/** The portal in light and dark, at desktop and phone width. */
async function screenshotEveryWay(page: Page, name: string, focus?: Locator): Promise<void> {
  if (!SCREENSHOTS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  const base = await page.evaluate(() => document.documentElement.dataset['theme'] ?? 'dark');
  for (const [width, height, form] of [
    [1280, 800, 'escritorio'],
    [390, 844, 'movil'],
  ] as const) {
    await page.setViewportSize({ width, height });
    // What the screen is about, in the middle of the panel that scrolls (not the page).
    await focus?.evaluate((element) => {
      element.scrollIntoView({ block: 'center' });
    });
    for (const theme of ['light', 'dark'] as const) {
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

/** A registered developer in the beta, with the terms accepted, and their application. */
async function developerWithApp(
  ctx: APIRequestContext,
  name: string,
  app: string,
): Promise<{ user: TestUser; applicationId: string }> {
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claimed = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `dev${suffix}`,
      displayName: name,
      email: `dev${suffix}@ejemplo.com`,
      password: PASSWORD,
    },
  });
  expect(claimed.ok()).toBe(true);
  sql(`INSERT INTO bot_developers (user_id) VALUES (${user.id});`);
  const created = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name: app, acceptTermsVersion: DEVELOPER_TERMS_VERSION },
  });
  expect(created.status()).toBe(201);
  const { application } = (await created.json()) as { application: { id: string } };
  return { user: { ...user, username: `dev${suffix}` }, applicationId: application.id };
}

const bell = (page: Page) => page.getByRole('button', { name: /^Bandeja de entrada/ });
const inbox = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });

test('asking for the verification from the portal, and an admin approving it', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const ctx = await apiRequest.newContext();
  const { user: ana, applicationId } = await developerWithApp(ctx, 'Ana Dados', 'Dados');
  // A confirmed email; 2FA and the description still missing.
  sql(`UPDATE users SET email_verified = true WHERE id = ${ana.id};`);
  await signIn(page, ana);
  const tab = page.getByRole('tabpanel', { name: 'Verificación' });

  await test.step('what’s missing, with where to fix it; nothing can be sent yet', async () => {
    await page.goto(`/developers/${applicationId}?tab=verification`);
    await expect(page.getByRole('heading', { name: 'Verificación', exact: true })).toBeVisible();
    await expect(tab).toContainText('Sin verificar, tu bot puede estar en hasta 100 servidores');
    await expect(tab).toContainText('En 0 de 100 servidores');
    const requirements = page.locator('[data-verification-requirements]');
    await expect(requirements.getByRole('button', { name: 'Confirmar correo' })).toHaveCount(0);
    await expect(requirements.getByRole('button', { name: 'Activarla' })).toBeVisible();
    await expect(requirements.getByRole('button', { name: 'Escribirla' })).toBeVisible();
    await expect(page.locator('[data-verification-send]')).toBeDisabled();
    await screenshotEveryWay(page, 'portal-1-falta');
    // The description is written in General.
    await requirements.getByRole('button', { name: 'Escribirla' }).click();
    await expect(page.getByRole('tab', { name: 'General' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  // 2FA and the description, done elsewhere.
  sql(`UPDATE users SET two_factor_enabled = true WHERE id = ${ana.id};`);
  sql(
    `UPDATE applications SET description = 'Tira dados y lleva la cuenta.' WHERE id = ${applicationId};`,
  );

  await test.step('the form checks the pages and the reason, then sends it', async () => {
    await page.goto(`/developers/${applicationId}?tab=verification`);
    const form = page.locator('[data-verification-form]');
    await form.getByLabel('URL de la política de privacidad').fill('http://dados.example/p');
    await form.getByLabel('URL de los términos de servicio').fill(TERMS);
    await form.getByRole('switch', { name: 'Contenido de los mensajes' }).click();
    await form.getByLabel('¿Para qué lee tu bot los mensajes?').fill('Para leer.');
    await page.locator('[data-verification-send]').click();
    await expect(form).toContainText('Pon una dirección https completa');
    await expect(form).toContainText('Cuéntanos un poco más: al menos 20 caracteres.');
    await form.getByLabel('URL de la política de privacidad').fill(PRIVACY);
    await form.getByLabel('¿Para qué lee tu bot los mensajes?').fill(REASON);
    await screenshotEveryWay(page, 'portal-2-formulario');
    await page.locator('[data-verification-send]').click();
    await expect(page.locator('[data-verification-status]')).toContainText(
      /Enviada el .+ · pendiente de revisión/,
    );
    await expect(tab).toContainText(REASON);
    await expect(page.locator('[data-verification-form]')).toHaveCount(0);
    await screenshotEveryWay(page, 'portal-3-pendiente');
    expect(sql(`SELECT verification_status FROM applications WHERE id = ${applicationId};`)).toBe(
      'pending',
    );
  });

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await panel.setViewportSize({ width: 1280, height: 900 });
  await signInToAdmin(panel, admin);

  await test.step('the panel’s queue shows the request, and an admin verifies it', async () => {
    await panel.goto(`${ADMIN_PANEL}/developers`);
    await panel.getByRole('tab', { name: 'Verificaciones' }).click();
    await expect(panel).toHaveURL(/\/developers\?view=verifications$/);
    const row = panel.locator(`[data-verification-request="${applicationId}"]`);
    await expect(row).toContainText('Dados');
    await expect(row).toContainText('Tira dados y lleva la cuenta.');
    await expect(row).toContainText(REASON);
    await expect(row.getByRole('link', { name: 'dados.example/privacidad' })).toHaveAttribute(
      'href',
      PRIVACY,
    );
    await screenshot(panel, 'panel-1-cola');
    // The application's page shows the same request.
    await row.getByRole('link', { name: /^Dados/ }).click();
    const block = panel.locator('[data-verification="pending"]');
    await expect(block).toContainText(REASON);
    await screenshot(panel, 'panel-2-aplicacion');
    await block.getByRole('button', { name: 'Verificar' }).click();
    await expect(panel.locator('[data-verification="verified"]')).toBeVisible();
    await expect(panel.locator('[data-verified-bot]').first()).toBeVisible();
    await screenshot(panel, 'panel-3-verificada');
  });

  await test.step('the owner hears it and sees it verified, with the check', async () => {
    await bell(page).click();
    await expect(inbox(page)).toContainText('Dados está verificado');
    await inbox(page).getByText('Dados está verificado').click();
    await expect(page).toHaveURL(new RegExp(`/developers/${applicationId}\\?tab=verification$`));
    await expect(page.locator('[data-verification-status]')).toContainText(/Verificado el /);
    await expect(page.locator('[data-verification-status] [data-verified-bot]')).toBeVisible();
    await screenshotEveryWay(page, 'portal-4-verificada');
    await page.getByRole('tab', { name: 'Bot' }).click();
    await expect(page.locator('[data-verified-bot]').first()).toBeVisible();
  });
});

test('a rejected verification shows why, and the form to ask again', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const ctx = await apiRequest.newContext();
  const { user: luis, applicationId } = await developerWithApp(ctx, 'Luis Dados', 'Rayo');
  sql(`UPDATE users SET email_verified = true, two_factor_enabled = true WHERE id = ${luis.id};`);
  sql(`UPDATE applications SET description = 'Avisa de tormentas.' WHERE id = ${applicationId};`);
  const asked = await ctx.post(`${API}/api/v1/applications/${applicationId}/verification`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { privacyPolicyUrl: PRIVACY, termsOfServiceUrl: TERMS, intents: {} },
  });
  expect(asked.status()).toBe(201);

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await panel.setViewportSize({ width: 1280, height: 900 });
  await signInToAdmin(panel, admin);

  await test.step('an admin rejects it with a reason of the list and a note', async () => {
    await panel.goto(`${ADMIN_PANEL}/developers?view=verifications`);
    const row = panel.locator(`[data-verification-request="${applicationId}"]`);
    await row.getByRole('button', { name: 'Rechazar' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Rechazar la verificación de Rayo' });
    const confirm = dialog.locator('[data-reject-verification-confirm]');
    await expect(confirm).toBeDisabled();
    await dialog.getByText('Política de privacidad', { exact: true }).click();
    await dialog.getByLabel('Nota para el dueño (opcional)').fill('La página da 404.');
    await screenshot(panel, 'panel-4-rechazar');
    await confirm.click();
    await expect(panel.getByRole('status')).toContainText(
      'Se ha rechazado la verificación de Rayo',
    );
    await expect(row).toHaveCount(0);
  });

  await test.step('the owner reads why, with the form filled to ask again', async () => {
    await signIn(page, luis);
    await page.goto(`/developers/${applicationId}?tab=verification`);
    const status = page.locator('[data-verification-status]');
    await expect(status).toContainText('Esta vez no hemos podido verificarlo');
    await expect(status).toContainText('Falta la política de privacidad');
    await expect(status).toContainText('La página da 404.');
    await expect(page.getByLabel('URL de la política de privacidad')).toHaveValue(PRIVACY);
    await expect(page.locator('[data-verification-send]')).toBeEnabled();
    await screenshotEveryWay(page, 'portal-5-rechazada');
  });
});

test('past 100 servers: the unreviewed intent goes off, and its review is asked and approved', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const ctx = await apiRequest.newContext();
  const { user: eva, applicationId } = await developerWithApp(ctx, 'Eva Faro', 'Faro');
  sql(`UPDATE users SET email_verified = true, two_factor_enabled = true WHERE id = ${eva.id};`);
  const headers = { ...ORIGIN, cookie: eva.cookie };
  const patched = await ctx.patch(`${API}/api/v1/applications/${applicationId}`, {
    headers,
    data: {
      description: 'Avisa de los barcos que llegan.',
      intents: { guildMembers: true, messageContent: true },
    },
  });
  expect(patched.status()).toBe(200);
  // Verified with MESSAGE_CONTENT reviewed (what approving a request that explains only that one
  // leaves), and in 100 servers: 99 bare ones and a real one of hers.
  const request = JSON.stringify({
    privacyPolicyUrl: PRIVACY,
    termsOfServiceUrl: TERMS,
    intents: { messageContent: REASON },
  });
  sql(
    `UPDATE applications SET verified_at = now(), verification_status = 'verified', guild_limit = 2500, verification_request = '${request}'::jsonb, flags = ${String(MEMBERS_LIMITED | CONTENT)} WHERE id = ${applicationId};`,
  );
  const fillers = Array.from({ length: 99 }, () => generate().toString());
  sql(
    [
      `INSERT INTO guilds (id, type, name) VALUES ${fillers.map((id) => `(${id}, 'server', 'Filler')`).join(', ')};`,
      `INSERT INTO application_installations (application_id, guild_id) VALUES ${fillers.map((id) => `(${applicationId}, ${id})`).join(', ')};`,
    ].join('\n'),
  );
  const guild = async (name: string): Promise<string> => {
    const created = await ctx.post(`${API}/api/v1/guilds`, { headers, data: { name } });
    expect(created.status()).toBe(201);
    return ((await created.json()) as { id: string }).id;
  };
  const install = async (guildId: string): Promise<void> => {
    const installed = await ctx.post(`${API}/api/v1/oauth2/authorize`, {
      headers,
      data: {
        clientId: toCompatId(BigInt(applicationId)).toString(),
        guildId,
        permissions: '0',
      },
    });
    expect(installed.status()).toBe(201);
  };
  await install(await guild('Puerto'));
  expect(sql(`SELECT flags FROM applications WHERE id = ${applicationId};`)).toBe(
    String(MEMBERS_LIMITED | CONTENT),
  );
  // The 101st: GUILD_MEMBERS, only free, goes off.
  await install(await guild('Faro del norte'));
  expect(sql(`SELECT flags FROM applications WHERE id = ${applicationId};`)).toBe(String(CONTENT));

  await signIn(page, eva);
  await page.goto(`/developers/${applicationId}`);
  const tab = page.getByRole('tabpanel', { name: 'Verificación' });

  await test.step('the inbox says which intent went off, and opens Verification', async () => {
    await bell(page).click();
    await expect(inbox(page)).toContainText('Faro está en más de 100 servidores');
    await expect(inbox(page)).toContainText(
      'Miembros del servidor queda apagado hasta que lo revise el equipo de Klang.',
    );
    await screenshot(page, 'portal-6-bandeja');
    await inbox(page).getByText('Faro está en más de 100 servidores').click();
    await expect(page).toHaveURL(new RegExp(`/developers/${applicationId}\\?tab=verification$`));
  });

  await test.step('the Bot tab: the reviewed one works, the other needs the review', async () => {
    await page.getByRole('tab', { name: 'Bot' }).click();
    const members = page.locator('[data-intent-review-state="needed"]');
    await expect(members).toContainText('Miembros del servidor');
    await expect(members).toContainText('Necesita revisión');
    await expect(members.getByRole('switch')).toBeDisabled();
    const content = page.locator('[data-intent-review-state="reviewed"]');
    await expect(content).toContainText('Contenido de los mensajes');
    await expect(content.getByRole('switch')).toBeChecked();
    await screenshotEveryWay(page, 'portal-7-bot-revision', content);
    await members.getByRole('button', { name: 'Pedir la revisión' }).click();
    await expect(page.getByRole('tab', { name: 'Verificación' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  await test.step('the review of the intent alone: verified meanwhile', async () => {
    const review = page.locator('[data-intent-review]');
    await expect(review).toContainText('Revisión de intents privilegiados');
    // Only the one it lacks, and no pages.
    await expect(review.getByRole('switch')).toHaveCount(1);
    await expect(review.getByLabel('URL de la política de privacidad')).toHaveCount(0);
    await review.getByRole('switch', { name: 'Miembros del servidor' }).click();
    await review
      .getByLabel('¿Para qué usa tu bot la lista de miembros?')
      .fill('Saluda a cada persona nueva por su nombre.');
    await screenshotEveryWay(page, 'portal-8-revision-intents');
    await page.locator('[data-verification-send]').click();
    await expect(tab).toContainText(/Revisión de intents enviada el .+ · pendiente/);
    await expect(page.locator('[data-verification-status]').first()).toContainText(
      /Verificado el /,
    );
    await expect(page.locator('[data-intent-review]')).toHaveCount(0);
    await screenshotEveryWay(page, 'portal-9-revision-pendiente');
  });

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await panel.setViewportSize({ width: 1280, height: 900 });
  await signInToAdmin(panel, admin);

  await test.step('the panel tags it as an intents review, with the new one', async () => {
    await panel.goto(`${ADMIN_PANEL}/developers?view=verifications`);
    const row = panel.locator(`[data-verification-request="${applicationId}"]`);
    await expect(row).toContainText('Revisión de intents');
    await expect(row).toContainText('Nuevo');
    await expect(row).toContainText('Saluda a cada persona nueva por su nombre.');
    await expect(row).toContainText(REASON);
    await screenshot(panel, 'panel-5-revision-intents');
    await row.getByRole('button', { name: 'Aprobar intents' }).click();
    await expect(panel.getByRole('status')).toContainText('Los intents de Faro están revisados');
  });

  await test.step('the owner hears it, and both intents are on', async () => {
    await page.reload();
    await bell(page).click();
    await expect(inbox(page)).toContainText('Los intents de Faro están revisados');
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Bot' }).click();
    await expect(page.locator('[data-intent-review-state="reviewed"]')).toHaveCount(2);
    await expect(page.locator('[data-intent-review-state="needed"]')).toHaveCount(0);
  });

  sql(`DELETE FROM guilds WHERE id IN (${fillers.join(', ')});`);
});
