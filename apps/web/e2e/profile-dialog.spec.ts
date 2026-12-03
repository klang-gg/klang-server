import { toCompatId } from '@klang/shared';

import { expect, test, type APIRequestContext, type Browser, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  WEB,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
  openProfileDialog,
} from './utils/users.js';

/**
 * The full-size profile (October 2026): "Friends since" under "Member
 * since" instead of "You're friends", the "⋯" with the person's menu ("Remove friend", with
 * confirmation), the tabs of what you have in common with their numbers, and the floating
 * toasts for what leaves no other trace ("ID copied").
 */

async function fetchApi<T>(
  context: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'GET',
  path: string,
  data?: unknown,
): Promise<T> {
  const response = await context.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json()) as T;
}

/** Creating servers is for registered accounts (docs/00). */
async function registered(context: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(context, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await fetchApi(context, user, 'POST', '/api/v1/users/@me/claim', {
    username: `e2e${suffix}`,
    displayName: name,
    email: `e2e${suffix}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  return { ...user, username: `e2e${suffix}` };
}

/** A server of `owner`'s with `guest` inside. Returns its id and #general's. */
async function serverWith(
  ca: APIRequestContext,
  owner: TestUser,
  cb: APIRequestContext,
  guest: TestUser,
  name: string,
): Promise<{ id: string; general: string }> {
  const server = await fetchApi<{ id: string; channels: { id: string; type: string }[] }>(
    ca,
    owner,
    'POST',
    '/api/v1/guilds',
    { name },
  );
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = await fetchApi<{ code: string }>(
    ca,
    owner,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(cb, guest, 'POST', `/api/v1/invites/${code}`);
  return { id: server.id, general };
}

async function tab(browser: Browser, user: TestUser): Promise<Page> {
  const context = await browser.newContext({
    locale: 'es-ES',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB });
  const page = await context.newPage();
  await signIn(page, user);
  return page;
}

test('a friend\'s profile: "Friends since", what you have in common and removing them from "⋯"', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cm = await playwright.request.newContext();
  const cp = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Marta');
  const pedro = await createUser(cp, 'Pedro');
  const workshop = await serverWith(ca, ana, cl, luis, 'Taller');
  await serverWith(ca, ana, cl, luis, 'Club');
  await makeFriends({ context: cl, user: luis }, { context: ca, user: ana });
  // Marta is friends with both; Pedro, only with Ana: he doesn't count.
  await makeFriends({ context: cm, user: marta }, { context: ca, user: ana });
  await makeFriends({ context: cm, user: marta }, { context: cl, user: luis });
  await makeFriends({ context: cp, user: pedro }, { context: ca, user: ana });

  const page = await tab(browser, ana);
  await page.goto(`/servers/${workshop.id}/${workshop.general}`);
  const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
  await members.getByText('Luis', { exact: true }).click();
  await openProfileDialog(page, 'Luis');
  const profile = page.getByRole('dialog', { name: 'Luis', exact: true });

  await test.step('"Friends since" under "Member since", without "You\'re friends"', async () => {
    await expect(profile.getByText('Miembro desde')).toBeVisible();
    await expect(profile.getByText('Amigos desde')).toBeVisible();
    await expect(profile.getByText('Sois amigos')).toHaveCount(0);
    // Today's date, with the short month (a line with its icon, docs/08).
    const today = new Date().toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
    await expect(profile.locator('[data-friends-since]')).toContainText(today);
  });

  await test.step('the tabs count what you have in common', async () => {
    await expect(profile.getByRole('tab', { name: 'Actividad' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(profile.getByRole('tab', { name: '1 amigo en común' })).toBeVisible();
    await expect(profile.getByRole('tab', { name: '2 servidores en común' })).toBeVisible();

    await profile.getByRole('tab', { name: '2 servidores en común' }).click();
    const servers = profile.getByRole('tabpanel');
    await expect(servers.getByRole('button', { name: 'Club' })).toBeVisible();
    await expect(servers.getByRole('button', { name: 'Taller' })).toBeVisible();

    await profile.getByRole('tab', { name: '1 amigo en común' }).click();
    const friends = profile.getByRole('tabpanel');
    await expect(friends.getByRole('button', { name: /Marta/ })).toBeVisible();
    await expect(friends.getByRole('button', { name: /Pedro/ })).toHaveCount(0);

    // A mutual friend opens right there.
    await friends.getByRole('button', { name: /Marta/ }).click();
    const martaProfile = page.getByRole('dialog', { name: 'Marta' });
    await expect(martaProfile.getByRole('tab', { name: 'Actividad' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // Ana's with Marta: Luis and Pedro are friends of both… Pedro isn't: only of Ana's.
    await expect(martaProfile.getByRole('tab', { name: '1 amigo en común' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(martaProfile).toHaveCount(0);
  });

  await test.step('"Copy user ID" from "⋯" says so in a toast', async () => {
    await members.getByText('Luis', { exact: true }).click();
    await openProfileDialog(page, 'Luis');
    await profile.getByRole('button', { name: 'Más opciones' }).click();
    const menu = page.getByRole('menu');
    // The same menu as the right click, without what's already in the profile.
    await expect(menu.getByRole('menuitem', { name: 'Ver el perfil' })).toHaveCount(0);
    await expect(menu.getByRole('menuitem', { name: 'Enviar un mensaje' })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Copiar el ID de usuario' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'ID copiado' })).toBeVisible();
    // The compatible id (docs/12, 11.1, N8).
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(toCompatId(BigInt(luis.id)).toString());
  });

  await test.step('"Remove friend" from "⋯", with confirmation and in red', async () => {
    await profile.getByRole('button', { name: 'Más opciones' }).click();
    const remove = page.getByRole('menu').getByRole('menuitem', { name: 'Quitar de amigos' });
    await expect(remove).toHaveClass(/text-danger-text/);
    await remove.click();
    const confirmation = page.getByRole('dialog', { name: 'Quitar a Luis de tus amigos' });
    await confirmation.getByRole('button', { name: 'Quitar de amigos' }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(
      page.getByRole('status').filter({ hasText: 'Has quitado a Luis de tus amigos' }),
    ).toBeVisible();
    await expect(profile.getByText('Amigos desde')).toHaveCount(0);
    await expect(profile.getByRole('button', { name: 'Añadir amigo' })).toBeVisible();
  });
});

test('your own profile: only "Activity", with no in-common tabs', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const workshop = await serverWith(ca, ana, cl, luis, 'Taller');

  const page = await tab(browser, ana);
  await page.goto(`/servers/${workshop.id}/${workshop.general}`);
  await page
    .getByRole('complementary', { name: 'Miembros del servidor' })
    .getByText('Ana', { exact: true })
    .click();
  await openProfileDialog(page, 'Ana');
  const profile = page.getByRole('dialog', { name: 'Ana', exact: true });
  await expect(profile.getByRole('tab')).toHaveCount(1);
  await expect(profile.getByRole('tab', { name: 'Actividad' })).toBeVisible();
  await expect(profile.getByText('Cuando juegues a algo, saldrá aquí.')).toBeVisible();
  await expect(profile.getByRole('button', { name: 'Más opciones' })).toHaveCount(0);
});
