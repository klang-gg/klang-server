import { confirmDecision, fillDecision } from './utils/decisions.js';
import { ADMIN_PANEL, totpCode, createStaffMember, sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Discovery (docs/00): the page with and without a session, the server setting and what
 * staff do from the admin panel (feature and remove). Against the real stack.
 *
 * Members are set with SQL: reaching ten through the interface would be ten accounts that
 * test nothing about Discovery. The rest, the way anyone would do it.
 */
const PASSWORD = 'una-contraseña-larga';
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function registered(
  ctx: APIRequestContext,
  name: string,
): Promise<TestUser & { login: string }> {
  const user = await createUser(ctx, name);
  const login = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const signUp = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: login,
      displayName: name,
      email: `${login}@ejemplo.com`,
      password: PASSWORD,
    },
  });
  expect(signUp.ok()).toBe(true);
  return { ...user, login };
}

/** A server of Bea's listed in Discovery and with 12 members (through SQL). */
async function serverInDiscovery(
  ctx: APIRequestContext,
  bea: TestUser,
  name: string,
  category = 'music',
): Promise<string> {
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: bea.cookie },
    data: { name },
  });
  const { id } = (await created.json()) as { id: string };
  sql(`UPDATE guilds SET member_count = 12 WHERE id = ${id};`);
  // Saving the setting invalidates the cached list: it shows right away, with the 12.
  const setting = await ctx.patch(`${API}/api/v1/guilds/${id}/discovery`, {
    headers: { ...ORIGIN, cookie: bea.cookie },
    data: {
      enabled: true,
      description: `Un servidor de prueba de Descubrir (${name}).`,
      category,
      tags: ['e2e'],
    },
  });
  expect(setting.ok()).toBe(true);
  return id;
}

test('without an account it can be seen, and joining leads to signing in and back inside the server', async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const bea = await registered(ctx, 'Bea');
  const name = `Sintes ${suffix}`;
  const id = await serverInDiscovery(ctx, bea, name);
  const ana = await registered(await apiRequest.newContext(), 'Ana');

  await page.goto(`/discover?q=${encodeURIComponent(name)}`);
  await expect(page.getByRole('heading', { name: 'Encuentra tu comunidad' })).toBeVisible();
  // Without a session there's sign in and create account, and nothing of the app's frame.
  await expect(page.getByRole('link', { name: 'Crear cuenta' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Servidores' })).toHaveCount(0);
  const card = page.getByRole('article', { name });
  await expect(card).toBeVisible();
  await expect(card.getByText('12 miembros')).toBeVisible();
  await expect(card.getByText('Música')).toBeVisible();

  await card.getByRole('button', { name: `Unirse a ${name}` }).click();
  await expect(page).toHaveURL(/\/auth\/login\?redirect=/);
  await page.getByLabel('Usuario o correo').fill(ana.login);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();

  // Back, it joins that server on its own and takes you inside.
  await expect(page).toHaveURL(new RegExp(`/servers/${id}`));
  await expect(page.getByRole('navigation', { name: `Canales de ${name}` })).toBeVisible();
});

test('a ?join= link joins nothing by itself: it shows the card, and joining takes a click', async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const bea = await registered(ctx, 'Bea');
  const name = `Enlace ${suffix}`;
  const id = await serverInDiscovery(ctx, bea, name);
  const ana = await createUser(ctx, 'Ana');
  await signIn(page, ana);

  // The address someone could send: with the id in quotes, as the router writes it.
  await page.goto(`/discover?q=${encodeURIComponent(name)}&join=%22${id}%22`);
  const card = page.getByRole('article', { name }).first();
  await expect(card).toBeVisible();
  const join = card.getByRole('button', { name: `Unirse a ${name}` });
  await expect(join).toBeVisible();
  // Nothing happened on its own: still in Discovery and not a member.
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/discover/);
  const before = await ctx.get(`${API}/api/v1/guilds/${id}`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
  });
  expect(before.ok()).toBe(false);

  await join.click();
  await expect(page).toHaveURL(new RegExp(`/servers/${id}`));
});

test("with an account: the rail's compass, search, filter and join", async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const bea = await registered(ctx, 'Bea');
  const music = `Synthwave ${suffix}`;
  const games = `Speedrun ${suffix}`;
  const musicId = await serverInDiscovery(ctx, bea, music, 'music');
  await serverInDiscovery(ctx, bea, games, 'gaming');
  const carla = await createUser(await apiRequest.newContext(), 'Carla');

  await signIn(page, carla);
  await page.goto('/messages');
  await page.getByRole('link', { name: 'Descubrir servidores' }).click();
  await expect(page).toHaveURL(/\/discover$/);
  await expect(page.getByRole('heading', { name: 'Descubrir', exact: true })).toBeVisible();

  await page.getByRole('searchbox', { name: 'Buscar servidores' }).fill(suffix);
  await expect(page).toHaveURL(new RegExp(`q=${suffix}`));
  await expect(page.getByRole('article', { name: music })).toBeVisible();
  await expect(page.getByRole('article', { name: games })).toBeVisible();

  // The category, from the frame's column.
  await page
    .getByRole('navigation', { name: 'Categorías' })
    .getByRole('link', { name: 'Juegos' })
    .click();
  await expect(page).toHaveURL(/category=gaming/);
  await expect(page.getByRole('article', { name: games })).toBeVisible();
  await expect(page.getByRole('article', { name: music })).toHaveCount(0);

  await page
    .getByRole('navigation', { name: 'Categorías' })
    .getByRole('link', { name: 'Todas' })
    .click();
  await page
    .getByRole('article', { name: music })
    .getByRole('button', { name: `Unirse a ${music}` })
    .click();
  await expect(page).toHaveURL(new RegExp(`/servers/${musicId}`));
  // Already in the rail; and back in Discovery, "Joined" leads inside.
  await expect(
    page.getByRole('navigation', { name: 'Servidores' }).getByRole('link', { name: music }),
  ).toBeVisible();
  await page.goto(`/discover?q=${suffix}`);
  await expect(
    page.getByRole('article', { name: music }).getByRole('link', { name: `Ir a ${music}` }),
  ).toBeVisible();
});

test("the server setting: list it and know why it doesn't show yet", async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const bea = await registered(ctx, 'Bea');
  const name = `Estudio ${suffix}`;
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: bea.cookie },
    data: { name },
  });
  const { id } = (await created.json()) as { id: string };

  await signIn(page, bea);
  await page.goto(`/servers/${id}`);
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Descubrir' }).click();
  await expect(settings.getByText('No sale en Descubrir.')).toBeVisible();

  await settings.getByRole('switch', { name: 'Aparecer en Descubrir' }).click();
  // Without a description or a category it can't be saved, and it says so.
  await expect(
    settings.getByText('Para aparecer hacen falta una descripción y una categoría.'),
  ).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Guardar cambios' })).toBeDisabled();

  await settings.getByLabel('Descripción').fill('Pomodoros en voz, cámaras apagadas.');
  await settings.getByLabel('Categoría').selectOption('study');
  await settings.getByRole('textbox', { name: 'Etiquetas' }).fill('pomodoro, Oposiciones');
  // The preview changes as you type.
  const preview = settings.getByRole('article', { name });
  await expect(preview.getByText('Pomodoros en voz, cámaras apagadas.')).toBeVisible();
  await expect(preview.getByText('oposiciones')).toBeVisible();

  await settings.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(settings.getByText('Guardado')).toBeVisible();
  // With one person, it's saved but doesn't show: it says so.
  await expect(
    settings.getByText(
      'Saldrá cuando tenga 10 miembros con cuenta (los invitados no cuentan): ahora tiene 1.',
    ),
  ).toBeVisible();
});

/**
 * The server staff feature, to remove it at the end: if the test fails halfway, it would stay
 * featured and showing, taking up a spot among the featured ones.
 */
const featuredByTheTest: string[] = [];

test.afterAll(() => {
  if (featuredByTheTest.length > 0) {
    sql(`DELETE FROM guilds WHERE id IN (${featuredByTheTest.join(', ')});`);
  }
});

test('staff feature a server and remove it from Discovery from the admin panel', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  const bea = await registered(ctx, 'Bea');
  const name = `Klang oficial ${suffix}`;
  const id = await serverInDiscovery(ctx, bea, name, 'community');
  featuredByTheTest.push(id);
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);

  const panel = await (await browser.newContext()).newPage();
  await panel.goto(`${ADMIN_PANEL}/sign-in`);
  await panel.getByLabel('Usuario o correo').fill(admin.email);
  await panel.getByLabel('Contraseña').fill(admin.password);
  await panel.getByRole('button', { name: 'Continuar' }).click();
  await panel.getByLabel('Código de verificación').fill(totpCode(admin.secret ?? ''));
  await panel.getByRole('button', { name: 'Entrar' }).click();

  // It's found in "In Discovery" and its page is opened.
  await panel.getByRole('link', { name: 'Servidores', exact: true }).click();
  await panel.getByRole('tab', { name: 'En Descubrir' }).click();
  await panel.getByPlaceholder('Buscar por nombre').fill(name);
  await panel.getByRole('link', { name: new RegExp(name) }).click();
  await expect(panel.getByText('Sale ahora')).toBeVisible();
  await panel.getByRole('button', { name: 'Destacar' }).click();
  await expect(panel.getByRole('button', { name: 'Quitar de destacados' })).toBeVisible();
  expect(sql(`SELECT discovery_featured_at IS NOT NULL FROM guilds WHERE id = ${id};`)).toBe('t');
  // At the top come the eight oldest featured, and featuring dates it now: with another
  // eight already featured in the database (the development one has them), this one wouldn't
  // get in. Its date is moved earlier (the server belongs to the test). Nobody has asked for
  // the list since featuring invalidated it, so the web computes it already with this date.
  sql(
    `UPDATE guilds SET discovery_featured_at = (SELECT min(discovery_featured_at) FROM guilds) - interval '1 minute' WHERE id = ${id};`,
  );

  // On the web, at the top, in "Featured".
  const web = await (await browser.newContext()).newPage();
  await web.goto('/discover');
  const featured = web.getByRole('region', { name: 'Destacados' });
  await expect(featured.getByRole('article', { name })).toBeVisible();
  await expect(featured.getByRole('article', { name }).getByText('Destacado')).toBeVisible();

  // Removing it is a decision with a notice to its owner (docs/18): a reason from the
  // catalog and the internal note, and it stops showing.
  await panel.getByRole('button', { name: 'Retirar de Descubrir' }).click();
  const dialog = panel.getByRole('dialog');
  await expect(dialog.locator('[data-decide]')).toBeDisabled();
  await fillDecision(dialog, { reason: 'Spam', internalNote: 'Prueba del equipo' });
  await expect(dialog.locator('[data-decision-notice]')).toBeVisible();
  await confirmDecision(dialog);
  await expect(panel.getByText('Retirado por el equipo')).toBeVisible();
  expect(
    sql(
      `SELECT count(*) FROM staff_audit_logs WHERE target_id = ${id} AND action IN ('discovery_feature', 'discovery_hide');`,
    ),
  ).toBe('2');

  await web.reload();
  await expect(web.getByRole('article', { name })).toHaveCount(0);
});
