import { landscape } from './utils/images.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  openOwnProfile,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Changing the profile and having it show everywhere without reloading (docs/03,
 * `USER_PROFILE_UPDATE`). The bug it guards against: "if I change it and open my profile from a
 * message I've sent, I don't get the new one".
 *
 * Ana changes her name, her avatar, her banner and her bio in Settings. Luis, who had her open
 * in a server, sees it without reloading on an old message of hers, on the mention she got, in
 * the member list, in his direct messages and in her profile opened from any of those places.
 * And Ana's other tab, too.
 */

async function fetchApi<T>(
  context: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PATCH',
  path: string,
  data: unknown = {},
): Promise<T> {
  const response = await context.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json()) as T;
}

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

/** A plain coloured square as a PNG, so the new avatar can be told apart from the old one. */
async function square(page: Page, color: string): Promise<Buffer> {
  const dataUrl = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('No 2D canvas.');
    g.fillStyle = fill;
    g.fillRect(0, 0, 128, 128);
    return canvas.toDataURL('image/png');
  }, color);
  return Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
}

test('a profile change shows right away everywhere, without reloading', async ({ browser }) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: cl, user: luis }, { context: ca, user: ana });
  await openDm(cl, luis, [ana.id]);

  // A server of Ana's with Luis inside, and an old message from each: Luis's mentions Ana.
  const server = await fetchApi<{ id: string; channels: { id: string }[] }>(
    ca,
    ana,
    'POST',
    '/api/v1/guilds',
    { name: 'Perfiles' },
  );
  const general = server.channels[0]?.id ?? '';
  const { code } = await fetchApi<{ code: string }>(
    ca,
    ana,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(cl, luis, 'POST', `/api/v1/invites/${code}`);
  await fetchApi(ca, ana, 'POST', `/api/v1/channels/${general}/messages`, {
    content: 'Hola, soy Ana',
  });
  await fetchApi(cl, luis, 'POST', `/api/v1/channels/${general}/messages`, {
    content: `Hola <@${ana.id}>`,
  });
  const inChannel = `/servers/${server.id}/${general}`;

  // Luis, with the channel open before the change.
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(inChannel);
  const messages = luisPage.getByRole('log');
  // Her avatar on her message and the mention in Luis's.
  await expect(messages.getByRole('button', { name: 'Ver el perfil de Ana' })).toHaveCount(2);
  const members = luisPage.getByRole('complementary', { name: 'Miembros del servidor' });
  await expect(members.getByText('Ana', { exact: true })).toBeVisible();

  // Ana's other tab, with the same channel open.
  const anaOtherPage = await (await browser.newContext()).newPage();
  await signIn(anaOtherPage, ana);
  await anaOtherPage.goto(inChannel);
  await expect(
    anaOtherPage.getByRole('log').getByRole('button', { name: 'Ver el perfil de Ana' }).first(),
  ).toBeVisible();

  // Ana changes everything in Settings › Profile.
  const anaPage = await (await browser.newContext()).newPage();
  await signIn(anaPage, ana);
  await anaPage.goto('/messages');
  await openOwnProfile(anaPage);
  const settings = anaPage.getByRole('dialog', { name: 'Ajustes' });
  await settings.locator('#avatar').setInputFiles({
    name: 'cara.png',
    mimeType: 'image/png',
    buffer: await square(anaPage, '#2f9e8f'),
  });
  await expect(settings.getByRole('img', { name: 'Tu avatar' })).toHaveAttribute(
    'src',
    /\/avatars\//,
  );
  const newAvatar =
    (await settings.getByRole('img', { name: 'Tu avatar' }).getAttribute('src')) ?? '';
  expect(newAvatar).not.toBe('');
  await settings.locator('#banner').setInputFiles({
    name: 'montes.png',
    mimeType: 'image/png',
    buffer: await landscape(anaPage, 1500, 600),
  });
  await expect(settings.locator('[data-banner] img')).toHaveAttribute('src', /\/banners\//);
  await settings.getByLabel('Nombre para mostrar').fill('Ana Nueva');
  await settings.getByLabel('Biografía').fill('Ahora con banner');
  await anaPage.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(anaPage.getByRole('button', { name: 'Guardar cambios' })).toHaveCount(0);

  // Luis, without reloading: the old message, the mention, the member list.
  const author = messages.getByRole('button', { name: 'Ver el perfil de Ana Nueva' });
  await expect(author).toHaveCount(2);
  await expect(author.first().locator('img')).toHaveAttribute('src', newAvatar);
  await expect(
    messages.getByRole('button', { name: 'Ver el perfil de Ana', exact: true }),
  ).toHaveCount(0);
  await expect(messages.getByText('@Ana Nueva')).toBeVisible();
  await expect(members.getByText('Ana Nueva', { exact: true })).toBeVisible();
  await expect(members.getByText('Ana', { exact: true })).toHaveCount(0);

  // Her profile, from the old message: everything new.
  await author.first().click();
  const profile = luisPage.getByRole('dialog', { name: 'Ana Nueva' });
  await expect(profile.getByText('Ahora con banner')).toBeVisible();
  await expect(profile.locator('[data-banner] img')).toHaveAttribute('src', /\/banners\//);
  await expect(profile.getByRole('img', { name: 'Avatar de Ana Nueva' })).toHaveAttribute(
    'src',
    newAvatar,
  );
  await luisPage.keyboard.press('Escape');
  await expect(profile).toHaveCount(0);

  // And from the member list, the same.
  await members.getByText('Ana Nueva', { exact: true }).click();
  await expect(profile.getByText('Ahora con banner')).toBeVisible();
  await expect(profile.locator('[data-banner] img')).toHaveAttribute('src', /\/banners\//);
  await luisPage.keyboard.press('Escape');

  // In his direct messages and his friends list.
  await luisPage.goto('/messages');
  await expect(
    luisPage.getByRole('navigation', { name: 'Conversaciones' }).getByText('Ana Nueva'),
  ).toBeVisible();

  // Ana's other tab: her old messages and her card, without reloading.
  const hers = anaOtherPage
    .getByRole('log')
    .getByRole('button', { name: 'Ver el perfil de Ana Nueva' });
  await expect(hers).toHaveCount(2);
  await expect(hers.first().locator('img')).toHaveAttribute('src', newAvatar);
  await expect(
    anaOtherPage.getByRole('button', { name: 'Tu estado y tu perfil' }).getByText('Ana Nueva'),
  ).toBeVisible();
  await anaOtherPage
    .getByRole('log')
    .getByRole('button', { name: 'Ver el perfil de Ana Nueva' })
    .first()
    .click();
  await expect(
    anaOtherPage.getByRole('dialog', { name: 'Ana Nueva' }).getByText('Ahora con banner'),
  ).toBeVisible();
});
