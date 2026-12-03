import { confirmDecision, fillDecision } from './utils/decisions.js';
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
 * Bots in the staff panel (Klang 0.0.25, U9; docs/07 point 9; docs/18): an admin adds an account
 * to the bots beta from Developers (beta), by its username; its application shows on its page
 * and has its own; suspending it is a decision whose notice reaches the owner live; reactivating
 * lifts it and says so; the bot's account shows its application; and taking the owner out of
 * the beta, after a confirmation, suspends it again until they're back.
 */

const PASSWORD = 'una-contraseña-larga';

/** A registered account (applications need one): an anonymous user that claims its account. */
async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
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
  return { ...user, username: `dev${suffix}` };
}

/** The application's state tag on its page (`data-application-state`). */
const state = (panel: Page) => panel.locator('[data-application] [data-application-state]');

test('the staff panel and bots: the beta, an application, suspending it and its notice', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const ctx = await apiRequest.newContext();
  const owner = await registered(ctx, 'Dueña de bots');

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, admin);

  await test.step('an admin adds the owner to the beta by username, with a note', async () => {
    await panel
      .getByRole('navigation')
      .getByRole('link', { name: 'Desarrolladores (beta)' })
      .click();
    await expect(panel.getByRole('heading', { name: 'Desarrolladores (beta)' })).toBeVisible();
    const form = panel.locator('[data-add-developer]');
    await form.getByLabel('Nombre de usuario o ID').fill('@no-existe-esta-cuenta');
    await form.getByRole('button', { name: 'Añadir a la beta' }).click();
    await expect(panel.getByRole('alert')).toHaveText(
      'No hay ninguna cuenta con ese nombre de usuario o ese ID.',
    );
    await form.getByLabel('Nombre de usuario o ID').fill(`@${owner.username}`);
    await form.getByLabel('Nota').fill('Prepara un bot de música');
    await form.getByRole('button', { name: 'Añadir a la beta' }).click();
    await expect(panel.getByRole('status')).toContainText('Dueña de bots está en la beta');
    const row = panel.locator(`[data-bot-developer="${owner.id}"]`);
    await expect(row).toContainText('Prepara un bot de música');
    await expect(row).toContainText('0 aplicaciones');
    await expect(row).toContainText('Aún sin aceptar los términos');
    expect(sql(`SELECT note FROM bot_developers WHERE user_id = ${owner.id}`)).toBe(
      'Prepara un bot de música',
    );
  });

  // In the beta, the owner creates an application (U8's portal; here through its API).
  const created = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: { name: 'Pingbot', acceptTermsVersion: '2026-11-14' },
  });
  expect(created.status()).toBe(201);
  const { application } = (await created.json()) as { application: { id: string } };

  const ownerPage = await (await browser.newContext()).newPage();
  await signIn(ownerPage, owner);
  await ownerPage.goto('/');

  await test.step('the owner’s page lists the application, which opens its page', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${owner.id}`);
    await expect(panel.getByRole('heading', { name: /Dueña de bots/ })).toContainText(
      'Beta de bots',
    );
    await panel.getByRole('tab', { name: /Aplicaciones/ }).click();
    await panel.locator(`[data-application-row="${application.id}"]`).click();
    await expect(panel.getByRole('heading', { name: /Pingbot/ })).toBeVisible();
    await expect(state(panel)).toHaveText('Activa');
    await expect(panel.locator('[data-application]')).toContainText('Dueña de bots');
    await expect(panel.locator('[data-installs]')).toHaveText('0 de 100');
    await expect(panel.locator('[data-application]')).toContainText('Último uso del token');
  });

  await test.step('a report about the bot leads to its application, not to the person', async () => {
    const reporterCtx = await apiRequest.newContext();
    const reporter = await createUser(reporterCtx, 'Reportadora');
    const reported = await reporterCtx.post(`${API}/api/v1/reports`, {
      headers: { ...ORIGIN, cookie: reporter.cookie },
      data: {
        targetType: 'user',
        userId: application.id,
        reason: 'spam',
        comment: 'Manda enlaces raros',
      },
    });
    expect(reported.ok()).toBe(true);
    const reportId = sql(
      `SELECT id FROM reports WHERE target_user_id = ${application.id} ORDER BY id DESC LIMIT 1`,
    );
    await panel.goto(`${ADMIN_PANEL}/reports/${reportId}`);
    await expect(panel.locator('article [data-bot-tag]')).toBeVisible();
    await panel.locator('[data-decide-open]').click();
    const dialog = panel.getByRole('dialog', { name: 'Decidir sobre Pingbot' });
    await expect(dialog).toContainText('Lo que verá su dueño');
    // The report's reason is suggested, and the notice is the application's.
    await expect(dialog.locator('[data-reason-chosen="spam"]')).toBeVisible();
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve suspended your application Pingbot',
    );
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await panel.getByRole('link', { name: 'Abrir su aplicación' }).click();
    await expect(panel.getByRole('heading', { name: /Pingbot/ })).toBeVisible();
    await reporterCtx.dispose();
  });

  await test.step('suspending it is a decision, with the notice its owner will get', async () => {
    await panel.locator('[data-suspend-open]').click();
    const dialog = panel.getByRole('dialog', { name: 'Decidir sobre Pingbot' });
    await expect(dialog).toContainText('Sobre la aplicación de un bot. Su dueño recibe el aviso.');
    await fillDecision(dialog, {
      reason: 'Spam',
      statement: 'Mandaba el mismo mensaje en todos los canales.',
      internalNote: 'Tres reportes de spam, comprobado.',
    });
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve suspended your application Pingbot',
    );
    await confirmDecision(dialog);
    await expect(state(panel)).toHaveText('Suspendida');
    await expect(panel.locator('[data-application-suspension="staff"]')).toContainText('Spam');
  });

  await test.step('the owner gets the notice live, and can appeal it', async () => {
    const notice = ownerPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice).toContainText('We’ve suspended your application Pingbot', {
      timeout: 10_000,
    });
    await expect(notice).toContainText('its token no longer works');
    await expect(notice).toContainText('Mandaba el mismo mensaje en todos los canales.');
    await expect(notice.getByRole('button', { name: 'Enviar el recurso' })).toBeVisible();
    await ownerPage.keyboard.press('Escape');
    // And it's in the bell (the inbox's notifications), as a decision.
    expect(
      sql(
        `SELECT count(*) FROM notifications WHERE user_id = ${owner.id} AND type = 'decision' AND data->>'type' = 'application_suspension'`,
      ),
    ).toBe('1');
  });

  await test.step('the bot’s account says it’s a bot and shows its application', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${application.id}`);
    await expect(panel.locator('[data-bot-tag]').first()).toBeVisible();
    const card = panel.locator('[data-bot-application]');
    await expect(card).toContainText('Pingbot');
    await expect(card).toContainText('Suspendida');
    await expect(card).toContainText('Dueña de bots');
    // A bot isn't decided about as a person: no "Decide" on its page.
    await expect(panel.locator('[data-decide-open]')).toHaveCount(0);
    await panel.getByRole('link', { name: 'Abrir la aplicación' }).click();
    await expect(panel.getByRole('heading', { name: /Pingbot/ })).toBeVisible();
  });

  await test.step('reactivating lifts the decision, with why, and tells the owner', async () => {
    await panel.locator('[data-reactivate-open]').click();
    const dialog = panel.getByRole('dialog', { name: 'Reactivar Pingbot' });
    await dialog.getByRole('textbox').fill('El recurso tenía razón');
    await dialog.getByRole('button', { name: 'Reactivar' }).click();
    await expect(state(panel)).toHaveText('Activa');
    expect(sql(`SELECT suspended_at IS NULL FROM applications WHERE id = ${application.id}`)).toBe(
      't',
    );
    // The owner's notice gains "lifted" (the decision, live in Settings › Decisions).
    await expect
      .poll(() =>
        sql(
          `SELECT revoked_at IS NOT NULL FROM platform_sanctions WHERE user_id = ${application.id} AND type = 'application_suspension'`,
        ),
      )
      .toBe('t');
    expect(
      sql(
        `SELECT reason FROM staff_audit_logs WHERE action = 'application_unsuspend' AND target_type = 'application' AND target_id = ${application.id}`,
      ),
    ).toBe('El recurso tenía razón');
  });

  await test.step('out of the beta, after confirming: its application is suspended', async () => {
    await panel.goto(`${ADMIN_PANEL}/developers`);
    const row = panel.locator(`[data-bot-developer="${owner.id}"]`);
    await expect(row).toContainText('1 aplicación');
    await row.locator('[data-remove-developer]').click();
    const dialog = panel.getByRole('dialog', { name: 'Sacar a Dueña de bots de la beta' });
    await expect(dialog).toContainText('Su aplicación se suspende al momento');
    await dialog.locator('[data-remove-developer-confirm]').click();
    await expect(row).toHaveCount(0);
    await panel.goto(`${ADMIN_PANEL}/applications/${application.id}`);
    await expect(state(panel)).toHaveText('Suspendida: su dueño salió de la beta');
    await expect(panel.locator('[data-application-suspension="beta_removed"]')).toBeVisible();
    // Leaving the beta isn't a decision: there's nothing to reactivate by hand.
    await expect(panel.locator('[data-reactivate-open]')).toHaveCount(0);
  });

  await ctx.dispose();
});

/**
 * U20 (decided on 16 November 2026): removing a bot's message tells its owner, live, in their
 * words and with the appeal; a ban of the owner stops their bot and the panel says why, without
 * "Reactivate"; lifting it brings the bot back with the same token.
 */
test('a bot’s owner: their bot’s message removed reaches them, and their ban stops the bot', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctx = await apiRequest.newContext();
  const owner = await registered(ctx, 'Dueño de Chispa');
  sql(`INSERT INTO bot_developers (user_id) VALUES (${owner.id}) ON CONFLICT DO NOTHING`);
  const created = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: { name: 'Chispa', acceptTermsVersion: '2026-11-14' },
  });
  expect(created.status()).toBe(201);
  const { application, token } = (await created.json()) as {
    application: { id: string; compatId: string };
    token: string;
  };
  const guild = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: { name: 'Casa de Chispa' },
  });
  const server = (await guild.json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const installed = await ctx.post(`${API}/api/v1/oauth2/authorize`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: { clientId: application.compatId, guildId: server.id, permissions: '3072' },
  });
  expect(installed.status()).toBe(201);
  const bot = { authorization: `Bot ${token}`, 'content-type': 'application/json' };
  const sent = await ctx.post(`${API}/api/v10/channels/${general}/messages`, {
    headers: bot,
    data: { content: 'Compra seguidores baratos' },
  });
  expect(sent.status()).toBe(200);
  const messageId = sql(
    `SELECT id FROM messages WHERE channel_id = ${general} AND author_id = ${application.id} LIMIT 1`,
  );

  const staffCtx = await apiRequest.newContext();
  const admin = await createStaffMember(staffCtx, 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, admin);
  const staff = { origin: ADMIN_PANEL, 'content-type': 'application/json' };

  const ownerPage = await (await browser.newContext()).newPage();
  await signIn(ownerPage, owner);
  await ownerPage.goto('/');
  // Connected (its server comes from the READY) before anything is decided.
  await expect(ownerPage.getByRole('link', { name: 'Casa de Chispa' })).toBeVisible();

  await test.step('removing its message tells its owner, live, and they can appeal', async () => {
    const removed = await staffCtx.post(`${API}/api/admin/v1/messages/${messageId}/remove`, {
      headers: staff,
      data: { reasonCode: 'spam', internalNote: 'Spam del bot en su propio servidor' },
    });
    expect(removed.status()).toBe(201);
    const notice = ownerPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice).toContainText(
      'We’ve removed a message from the bot of your application Chispa',
      { timeout: 10_000 },
    );
    await expect(notice).toContainText('its bot wrote');
    await expect(notice.getByRole('button', { name: 'Enviar el recurso' })).toBeVisible();
    await ownerPage.keyboard.press('Escape');
  });

  let banId = '';
  await test.step('banning the owner stops the bot, and the panel says why', async () => {
    const ban = await staffCtx.post(`${API}/api/admin/v1/sanctions`, {
      headers: staff,
      data: {
        type: 'ban',
        userId: owner.id,
        reasonCode: 'spam',
        internalNote: 'Spam con su cuenta y con su bot',
      },
    });
    expect(ban.status()).toBe(201);
    banId = ((await ban.json()) as { id: string }).id;
    expect((await ctx.get(`${API}/api/v10/users/@me`, { headers: bot })).status()).toBe(401);
    await panel.goto(`${ADMIN_PANEL}/applications/${application.id}`);
    await expect(state(panel)).toHaveText('Suspendida: la cuenta del dueño está parada');
    await expect(panel.locator('[data-application-suspension="owner_blocked"]')).toContainText(
      'Vuelve a funcionar cuando eso acaba',
    );
    // It isn't the staff's: nothing to reactivate by hand.
    await expect(panel.locator('[data-reactivate-open]')).toHaveCount(0);
  });

  await test.step('lifting the ban brings the bot back, with the same token', async () => {
    const lifted = await staffCtx.post(`${API}/api/admin/v1/sanctions/${banId}/revoke`, {
      headers: staff,
      data: { reason: 'Lo revisamos otra vez' },
    });
    expect(lifted.status()).toBe(204);
    await panel.reload();
    await expect(state(panel)).toHaveText('Activa');
    expect((await ctx.get(`${API}/api/v10/users/@me`, { headers: bot })).status()).toBe(200);
  });

  await ctx.dispose();
  await staffCtx.dispose();
});
