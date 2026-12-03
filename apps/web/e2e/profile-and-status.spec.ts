import { sql } from './utils/staff.js';
import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The global profile of Klang 0.0.28 (docs/07, U2; acceptance 1 and 3): a custom status that the
 * others see at once in the member list and the card, and that clears itself when it expires, in
 * every tab and without reloading; pronouns and links in the profile; and, with Plus, the
 * two-colour theme (without a plan, Settings › Profile offers the plans instead).
 */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(response.ok()).toBe(true);
}

/** Plus given by the staff (`plan_grants`), the way the panel gives it: what `planOf` reads. */
function grantPlus(userId: string): void {
  sql(
    `insert into plan_grants (id, user_id, plan, reason, created_by)
     values ((extract(epoch from clock_timestamp()) * 1000)::bigint * 4194304 + (random() * 4000000)::bigint,
             ${userId}, 'plus', 'profile-and-status.spec', ${userId});`,
  );
}

const membersOf = (page: Page) =>
  page.getByRole('complementary', { name: 'Miembros del servidor' });

test('a custom status, pronouns, links and the two-colour theme reach whoever sees you', async ({
  browser,
  page,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  grantPlus(ana.id);
  const luis = await createUser(cl, 'Luis');
  const asAna = { ...ORIGIN, cookie: ana.cookie };
  const asLuis = { ...ORIGIN, cookie: luis.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers: asAna, data: { name: 'Perfiles' } })
  ).json()) as { id: string; systemChannelId: string };
  const channel = server.systemChannelId;
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${channel}/invites`, { headers: asAna, data: {} })
  ).json()) as { code: string };
  expect((await cl.post(`${API}/api/v1/invites/${code}`, { headers: asLuis })).ok()).toBe(true);

  // Ana in this tab; Luis in another window, looking at the server's members.
  await signIn(page, ana);
  await page.setViewportSize({ width: 1400, height: 860 });
  await page.goto(`/servers/${server.id}/${channel}`);
  const luisContext = await browser.newContext({ locale: 'es-ES' });
  const luisPage = await luisContext.newPage();
  await signIn(luisPage, luis);
  await luisPage.setViewportSize({ width: 1400, height: 860 });
  await luisPage.goto(`/servers/${server.id}/${channel}`);
  await expect(membersOf(luisPage).getByText('Ana', { exact: true })).toBeVisible();

  await test.step('Ana sets a status from her card; Luis sees it in the list at once', async () => {
    await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
    await page.getByRole('menuitem', { name: 'Poner un estado personalizado' }).click();
    const dialog = page.getByRole('dialog', { name: 'Poner un estado personalizado' });
    await dialog.getByLabel('¿Qué estás haciendo?').fill('De vacaciones');
    await dialog.getByRole('radio', { name: '30 minutos' }).click();
    await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // Under her own name, on her card.
    await expect(
      page.getByRole('button', { name: 'Tu estado y tu perfil' }).getByText('De vacaciones'),
    ).toBeVisible();
    // And Luis, without reloading, under her name in the members.
    await expect(membersOf(luisPage).getByText('De vacaciones')).toBeVisible();
  });

  await test.step('pronouns, a link and the theme from Settings › Profile', async () => {
    await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
    await page.getByRole('menuitem', { name: 'Editar tu perfil' }).click();
    const settings = page.getByRole('dialog', { name: 'Ajustes' });
    await settings.getByLabel('Pronombres').fill('ella');
    await settings.getByRole('button', { name: 'Añadir un enlace' }).click();
    // A link that isn't https is refused right there, and the save waits for it.
    await settings.getByLabel('Enlace 1', { exact: true }).fill('http://ana.example.com');
    await expect(
      settings.getByText('Escribe el enlace entero, que empiece por https://.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Guardar cambios' })).toBeDisabled();
    await settings.getByLabel('Enlace 1', { exact: true }).fill('https://ana.example.com/blog');
    await settings.getByLabel('Etiqueta del enlace 1').fill('Blog');
    await settings.getByRole('button', { name: 'Añadir un tema' }).click();
    // The preview wears it at once.
    await expect(settings.locator('[data-profile-preview]').locator('xpath=..')).toHaveAttribute(
      'data-profile-theme',
      /light|dark/,
    );
    await page.getByRole('button', { name: 'Guardar cambios' }).click();
    await expect(page.getByText('Guardado')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('Luis opens her card: status, pronouns, link and theme', async () => {
    await membersOf(luisPage).getByText('Ana', { exact: true }).click();
    const card = luisPage.getByRole('dialog', { name: 'Perfil de Ana' });
    await expect(card.locator('[data-pronouns]')).toHaveText('ella');
    await expect(card.locator('[data-profile-custom-status]')).toHaveText('De vacaciones');
    const link = card.getByRole('link', { name: /Blog/ });
    await expect(link).toHaveAttribute('href', 'https://ana.example.com/blog');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toContainText('ana.example.com');
    await expect(card.locator('[data-profile-theme]')).toHaveAttribute(
      'data-profile-theme',
      /light|dark/,
    );
    await luisPage.keyboard.press('Escape');
  });

  await test.step('Luis, without a plan, gets the plans instead of the theme', async () => {
    await luisPage.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
    await luisPage.getByRole('menuitem', { name: 'Editar tu perfil' }).click();
    const settings = luisPage.getByRole('dialog', { name: 'Ajustes' });
    await expect(
      settings.getByText('El tema de perfil con dos colores viene con Plus y Pro.'),
    ).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Añadir un tema' })).toHaveCount(0);
    // And the API says no even if the client tries (docs/15).
    const forced = await cl.patch(`${API}/api/v1/users/@me`, {
      headers: asLuis,
      data: { profileColors: [0x112233, 0x445566] },
    });
    expect(forced.status()).toBe(403);
    await luisPage.keyboard.press('Escape');
  });

  await test.step('a status that expires clears itself in both tabs, without reloading', async () => {
    // Seconds instead of the menu's 30 minutes: written straight in, and Ana's tab reconnects
    // so her gateway sets its timer from it (as it does with every READY).
    sql(
      `update users set custom_status_text = 'Vuelvo enseguida', custom_status_emoji = null,
         custom_status_expires_at = now() + interval '8 seconds' where id = ${ana.id};`,
    );
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Tu estado y tu perfil' }).getByText('Vuelvo enseguida'),
    ).toBeVisible();
    await expect(membersOf(luisPage).getByText('Vuelvo enseguida')).toBeVisible();

    await expect(membersOf(luisPage).getByText('Vuelvo enseguida')).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(
      page.getByRole('button', { name: 'Tu estado y tu perfil' }).getByText('Vuelvo enseguida'),
    ).toHaveCount(0);
    // The gateway cleared it in Postgres too: it doesn't come back on reloading.
    await expect
      .poll(() => sql(`select coalesce(custom_status_text, '') from users where id = ${ana.id};`))
      .toBe('');
  });

  await luisContext.close();
});
