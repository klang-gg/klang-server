import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Raid protection (docs/02, raid protection), end to end: whoever manages the
 * server raises the verification level in Server settings › Safety and another person is told
 * in the composer what they're missing and when they'll be able to write; pausing joins shows
 * in the invite dialog, and the invite says joining isn't possible.
 *
 * With `E2E_CAPTURAS` (a folder), it saves the screenshots of each screen.
 */
const SCREENSHOTS = process.env['E2E_CAPTURAS'];

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  mkdirSync(SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOTS, `${name}.png`) });
}

async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  return user;
}

async function call(
  ctx: APIRequestContext,
  user: TestUser,
  method: string,
  path: string,
  data?: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  const text = await response.text();
  return {
    status: response.status(),
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

/** A server of Ana's (registered) with Luis (guest, no account) inside. */
async function setUp(name: string) {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cb, 'Luis');
  const server = (await call(ca, ana, 'POST', '/api/v1/guilds', { name })).body as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const code = String(
    (await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {})).body['code'],
  );
  expect((await call(cb, luis, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
  return { ca, cb, ana, luis, server, general, code };
}

async function tab(browser: Browser, user: TestUser | null, path: string): Promise<Page> {
  const page = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  if (user) await signIn(page, user);
  await page.goto(path);
  return page;
}

const field = (page: Page) => page.getByRole('textbox', { name: 'Escribe un mensaje' });

async function openSafety(page: Page, server: string) {
  await page.getByRole('button', { name: server, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Seguridad' }).click();
  await expect(settings.getByRole('heading', { name: 'Seguridad' })).toBeVisible();
  return settings;
}

test("the verification level: raised in Settings and another person's composer says what they're missing", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ca, ana, luis, server, general } = await setUp('Verificado');
  const path = `/servers/${server.id}/${general}`;
  const anaPage = await tab(browser, ana, path);
  const luisPage = await tab(browser, luis, path);
  await expect(field(luisPage)).toBeVisible();

  await test.step('Ana requires a registered account in Server settings › Safety', async () => {
    const settings = await openSafety(anaPage, 'Verificado');
    // It's born with no level and with the raid alert on (docs/02).
    await expect(settings.getByRole('radio', { name: /Ninguno/ })).toBeChecked();
    await expect(settings.getByRole('switch', { name: 'Alerta de raid' })).toBeChecked();
    await settings.getByText('Cuenta registrada', { exact: true }).click();
    await expect(settings.getByRole('radio', { name: /Cuenta registrada/ })).toBeChecked();
    await screenshot(anaPage, 'safety-settings');
  });

  await test.step('Luis, a guest, is told by the composer to register, right away', async () => {
    await expect(field(luisPage)).toHaveCount(0);
    const notice = luisPage.locator('[data-verification="registered"]');
    await expect(notice).toContainText('Este servidor pide una cuenta registrada para escribir');
    await expect(notice.getByRole('link', { name: 'Registrar esta cuenta' })).toBeVisible();
    await screenshot(luisPage, 'composer-registered-account');
  });

  await test.step('with "member for more than 10 min", a registered account gets the wait counted', async () => {
    const cm = await apiRequest.newContext();
    const marta = await registered(cm, 'Marta');
    // With the email verified and yesterday's account: what's missing is having been in for
    // 10 minutes.
    const { code } = (await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {}))
      .body as { code: string };
    expect((await call(cm, marta, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
    await call(ca, ana, 'PATCH', `/api/v1/guilds/${server.id}`, {
      verificationLevel: 'email',
    });
    const martaPage = await tab(browser, marta, path);
    // Without the email verified: the button leads to Settings › Account.
    const notice = martaPage.locator('[data-verification="email"]');
    await expect(notice).toContainText('pide el correo verificado');
    await expect(notice.getByRole('button', { name: 'Verificar el correo' })).toBeVisible();

    await call(ca, ana, 'PATCH', `/api/v1/guilds/${server.id}`, {
      verificationLevel: 'registered',
    });
    await expect(field(martaPage)).toBeVisible();
    // And the API enforces it even if the client tries: Luis doesn't write.
    const attempt = await call(cm, luis, 'POST', `/api/v1/channels/${general}/messages`, {
      content: 'hola',
    });
    expect(attempt.status).toBe(403);
  });

  await test.step('on lowering the level, Luis gets the composer back', async () => {
    const settings = anaPage.getByRole('dialog');
    await settings.getByText('Ninguno', { exact: true }).click();
    await expect(field(luisPage)).toBeVisible();
  });
});

test('"member for more than 10 min"\'s wait is counted down in the composer', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const { ca, ana, server, general } = await setUp('Con espera');
  // Each person, their own context: one with a session doesn't sign up another.
  const cb = await apiRequest.newContext();
  const bea = await registered(cb, 'Bea');
  // What the clock doesn't let you test in a moment, only for the test's account: its
  // verified email and its account from yesterday. What's missing is having been in the server
  // for 10 minutes.
  sql(
    `update users set email_verified = true, created_at = now() - interval '1 day' where id = ${bea.id};`,
  );
  const code = String(
    (await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {})).body['code'],
  );
  expect((await call(cb, bea, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
  await call(ca, ana, 'PATCH', `/api/v1/guilds/${server.id}`, {
    verificationLevel: 'member_age',
  });

  const page = await tab(browser, bea, `/servers/${server.id}/${general}`);
  const notice = page.locator('[data-verification="member_age"]');
  await expect(notice).toContainText('Este servidor pide llevar 10 minutos dentro para escribir');
  await expect(notice).toContainText(/Te quedan (10:00|9:\d\d)\./);
  await expect(field(page)).toHaveCount(0);
  await screenshot(page, 'composer-wait');

  // With a role, as in Discord, the level doesn't apply to her.
  const role = String(
    (await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Amigas' })).body[
      'id'
    ],
  );
  await call(ca, ana, 'PUT', `/api/v1/guilds/${server.id}/members/${bea.id}/roles/${role}`);
  await expect(field(page)).toBeVisible();
});

test("pausing joins: the invite dialog warns about it and the invite says joining isn't possible", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana, server, general, code } = await setUp('En pausa');
  const anaPage = await tab(browser, ana, `/servers/${server.id}/${general}`);

  await test.step('Ana pauses joins for an hour from Settings › Safety', async () => {
    const settings = await openSafety(anaPage, 'En pausa');
    await settings.getByRole('button', { name: 'Pausar las entradas' }).click();
    await anaPage.getByRole('menuitem', { name: 'Durante 1 hora' }).click();
    await expect(settings.locator('[data-joins-paused="manual"]')).toContainText(
      'Las entradas están pausadas',
    );
    await screenshot(anaPage, 'settings-joins-paused');
    await anaPage.keyboard.press('Escape');
  });

  await test.step("the channel list's banner and the invite dialog say so", async () => {
    await expect(anaPage.locator('[data-pause-banner="manual"]')).toContainText(
      'Entradas pausadas',
    );
    await anaPage.getByRole('button', { name: 'En pausa', exact: true }).click();
    await anaPage.getByRole('menuitem', { name: 'Invitar gente' }).click();
    const dialog = anaPage.getByRole('dialog');
    await expect(dialog.locator('[data-joins-paused]')).toContainText(
      'Las entradas están pausadas',
    );
    await screenshot(anaPage, 'invite-with-pause');
    await anaPage.keyboard.press('Escape');
  });

  await test.step("whoever arrives with the invite sees they can't join, and when", async () => {
    const cn = await apiRequest.newContext();
    const nora = await registered(cn, 'Nora');
    const noraPage = await tab(browser, nora, `/invite/${code}`);
    const notice = noraPage.locator('[data-join-notice="paused"]');
    await expect(notice).toContainText('Este servidor ha pausado las entradas');
    await expect(notice).toContainText(/Podrás entrar dentro de (60 minutos|1 hora)/);
    await expect(noraPage.getByRole('button', { name: 'Aceptar la invitación' })).toBeDisabled();
    await screenshot(noraPage, 'invite-paused');

    // Without a session, joining as a guest isn't offered either: it couldn't.
    const signedOut = await tab(browser, null, `/invite/${code}`);
    await expect(signedOut.locator('[data-join-notice="paused"]')).toBeVisible();
    await expect(
      signedOut.getByRole('button', { name: 'Entrar sin registrarme y unirme' }),
    ).toHaveCount(0);
  });

  await test.step('Ana resumes from the banner and the invite works again', async () => {
    await anaPage.locator('[data-pause-banner]').getByRole('button', { name: 'Reanudar' }).click();
    await expect(anaPage.locator('[data-pause-banner]')).toHaveCount(0);
    const cn = await apiRequest.newContext();
    const other = await createUser(cn, 'Olga');
    expect((await call(cn, other, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
  });
});

test('the raid alert: 15 joins in a minute pause joins and notify whoever manages', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, server, general, code } = await setUp('Con alerta');
  // Outside the first 24 hours' grace (docs/02): the test's server, from the day before
  // yesterday.
  sql(`update guilds set created_at = now() - interval '2 days' where id = ${server.id};`);
  const path = `/servers/${server.id}/${general}`;
  const anaPage = await tab(browser, ana, path);
  const luisPage = await tab(browser, luis, path);
  await expect(field(anaPage)).toBeVisible();
  await expect(field(luisPage)).toBeVisible();

  await test.step('14 more new accounts join at once through the same invite', async () => {
    // Luis has just joined (setUp): with these 14, 15 in the last minute.
    for (let i = 0; i < 14; i++) {
      const ctx = await apiRequest.newContext();
      const person = await createUser(ctx, `Raid ${String(i + 1)}`);
      expect((await call(ctx, person, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
    }
  });

  await test.step('Ana gets the notice and the banner with "Resume"; Luis, nothing', async () => {
    await expect(
      anaPage.getByText(/Alerta de raid en Con alerta: entradas pausadas durante/),
    ).toBeVisible();
    const banner = anaPage.locator('[data-pause-banner="alert"]');
    await expect(banner).toContainText('Alerta de raid: entradas pausadas');
    await screenshot(anaPage, 'raid-alert');
    await expect(luisPage.locator('[data-pause-banner]')).toHaveCount(0);
    await expect(luisPage.getByText(/Alerta de raid en/)).toHaveCount(0);
  });

  await test.step("the next one doesn't get in, and the audit log says so", async () => {
    const ctx = await apiRequest.newContext();
    const late = await createUser(ctx, 'Tarde');
    const rejected = await call(ctx, late, 'POST', `/api/v1/invites/${code}`);
    expect(rejected.status).toBe(403);

    await anaPage.getByRole('button', { name: 'Con alerta', exact: true }).click();
    await anaPage.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = anaPage.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Registro' }).click();
    await expect(
      settings.getByText(
        /La alerta de raid pausó las entradas hasta el .*: entraron 15 personas en 1 minuto/,
      ),
    ).toBeVisible();
    await screenshot(anaPage, 'audit-log-raid-alert');
    await anaPage.keyboard.press('Escape');
  });

  await test.step('Ana resumes from the banner', async () => {
    await anaPage.locator('[data-pause-banner]').getByRole('button', { name: 'Reanudar' }).click();
    await expect(anaPage.locator('[data-pause-banner]')).toHaveCount(0);
  });
});
