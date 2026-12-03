import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type Locator,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The per-server profile (Klang 0.0.28, P3), end to end: Luis sets another avatar, banner and bio
 * in one server from its menu, with the preview; the others see them right away there (next to his
 * messages, in the member list and in his card), and in another server his usual ones.
 */

/** A real 1×1 PNG: what the browser uploads. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function call(
  user: TestUser,
  method: 'post' | 'get' | 'put',
  path: string,
  data?: unknown,
): Promise<unknown> {
  const ctx = await apiRequest.newContext();
  const response = await ctx[method](`${API}${path}`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
  return response.status() === 204 ? null : response.json();
}

async function registered(name: string): Promise<TestUser> {
  const ctx = await apiRequest.newContext();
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
  return { ...user, username: `e2e${suffix}` };
}

/** A server of Ana's, with the people inside and one message from each in #general. */
async function serverWith(
  ana: TestUser,
  name: string,
  people: readonly { user: TestUser; says: string }[],
): Promise<{ id: string; general: string }> {
  const server = (await call(ana, 'post', '/api/v1/guilds', { name })) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = (await call(ana, 'post', `/api/v1/channels/${general}/invites`, {})) as {
    code: string;
  };
  for (const { user, says } of people) {
    if (user.id !== ana.id) await call(user, 'post', `/api/v1/invites/${code}`);
    await call(user, 'post', `/api/v1/channels/${general}/messages`, { content: says });
  }
  return { id: server.id, general };
}

async function tab(browser: Browser, user: TestUser, path: string): Promise<Page> {
  const context = await browser.newContext({ locale: 'es-ES', colorScheme: 'dark' });
  const page = await context.newPage();
  await signIn(page, user);
  await page.goto(path);
  return page;
}

const members = (page: Page): Locator =>
  page.getByRole('complementary', { name: 'Miembros del servidor' });
const message = (page: Page, text: string): Locator =>
  page.locator('article').filter({ hasText: text });

test('an avatar, a banner and a bio of his own in one server: there those, elsewhere his usual ones', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const luis = await registered('Luis');
  const maps = await serverWith(ana, 'Mapas', [
    { user: ana, says: 'bienvenidos' },
    { user: luis, says: 'hola desde Luis' },
  ]);
  const other = await serverWith(ana, 'Otro', [{ user: luis, says: 'aquí soy el de siempre' }]);

  const luisPage = await tab(browser, luis, `/servers/${maps.id}/${maps.general}`);
  const anaPage = await tab(browser, ana, `/servers/${maps.id}/${maps.general}`);
  await expect(members(anaPage).getByRole('button', { name: /Luis/ })).toBeVisible();
  // Before: his usual face, without an image (the initial).
  await expect(message(anaPage, 'hola desde Luis').locator('img')).toHaveCount(0);

  await test.step('Luis edits it from the server menu, with the preview', async () => {
    await luisPage.getByRole('button', { name: 'Mapas', exact: true }).click();
    await luisPage.getByRole('menuitem', { name: 'Editar perfil del servidor' }).click();
    const dialog = luisPage.getByRole('dialog', { name: 'Editar perfil del servidor' });
    await expect(dialog.getByText('Cómo te ven en Mapas.', { exact: false })).toBeVisible();
    // Without a plan: no GIF in the picker, and the line that says where animated ones come from.
    await expect(
      dialog.getByText('Los avatares y banners animados vienen con Plus o Pro.'),
    ).toBeVisible();
    await expect(dialog.locator('input[type="file"]').first()).toHaveAttribute(
      'accept',
      'image/png,image/jpeg,image/webp',
    );
    // Nothing of his own yet: nothing to go back to.
    await expect(dialog.getByRole('button', { name: 'Usar el de siempre' })).toHaveCount(0);

    await dialog
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: 'cara.png', mimeType: 'image/png', buffer: PNG });
    await expect(dialog.getByRole('button', { name: 'Usar el de siempre' })).toBeVisible();
    await expect(dialog.locator('img[src*="/guild-avatars/"]')).not.toHaveCount(0);

    await dialog
      .locator('input[type="file"]')
      .nth(1)
      .setInputFiles({ name: 'fondo.png', mimeType: 'image/png', buffer: PNG });
    await expect(dialog.getByText('Cambiar banner')).toBeVisible();
    await expect(dialog.locator('img[src*="/guild-banners/"]')).not.toHaveCount(0);

    const bio = dialog.getByRole('textbox', { name: 'Biografía' });
    await bio.fill('Aquí soy el de los mapas');
    // The preview follows as you type.
    await expect(
      dialog.getByText('Aquí soy el de los mapas', { exact: true }).last(),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog.getByText('Guardado')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cerrar' }).first().click();
    await expect(dialog).toHaveCount(0);
  });

  await test.step('Ana sees it right away in that server: messages, members and his card', async () => {
    await expect(
      message(anaPage, 'hola desde Luis').locator(`img[src*="/guild-avatars/${maps.id}/"]`),
    ).toHaveCount(1);
    await expect(members(anaPage).locator(`img[src*="/guild-avatars/${maps.id}/"]`)).toHaveCount(1);
    await message(anaPage, 'hola desde Luis')
      .getByRole('button', { name: 'Luis', exact: true })
      .click();
    const card = anaPage.getByRole('dialog', { name: /Luis/ });
    await expect(card.getByText('Aquí soy el de los mapas')).toBeVisible();
    await expect(card.locator(`img[src*="/guild-banners/${maps.id}/"]`)).toHaveCount(1);
    await anaPage.keyboard.press('Escape');
  });

  await test.step('his own card in that server leads to the editor', async () => {
    await message(luisPage, 'hola desde Luis')
      .getByRole('button', { name: 'Luis', exact: true })
      .click();
    const card = luisPage.getByRole('dialog', { name: /Luis/ });
    await card.getByRole('button', { name: 'Editar perfil del servidor' }).click();
    await expect(
      luisPage.getByRole('dialog', { name: 'Editar perfil del servidor' }),
    ).toBeVisible();
    await luisPage.keyboard.press('Escape');
  });

  await test.step('in another server, his usual ones', async () => {
    await anaPage.goto(`/servers/${other.id}/${other.general}`);
    await expect(message(anaPage, 'aquí soy el de siempre')).toBeVisible();
    await expect(message(anaPage, 'aquí soy el de siempre').locator('img')).toHaveCount(0);
    await message(anaPage, 'aquí soy el de siempre')
      .getByRole('button', { name: 'Luis', exact: true })
      .click();
    const card = anaPage.getByRole('dialog', { name: /Luis/ });
    await expect(card).toBeVisible();
    await expect(card.getByText('Aquí soy el de los mapas')).toHaveCount(0);
    await expect(card.locator('img[src*="/guild-banners/"]')).toHaveCount(0);
    await anaPage.keyboard.press('Escape');
  });

  await test.step('going back to his usual avatar reaches Ana too', async () => {
    await anaPage.goto(`/servers/${maps.id}/${maps.general}`);
    await expect(
      message(anaPage, 'hola desde Luis').locator(`img[src*="/guild-avatars/"]`),
    ).toHaveCount(1);
    await luisPage.getByRole('button', { name: 'Mapas', exact: true }).click();
    await luisPage.getByRole('menuitem', { name: 'Editar perfil del servidor' }).click();
    const dialog = luisPage.getByRole('dialog', { name: 'Editar perfil del servidor' });
    await dialog.getByRole('button', { name: 'Usar el de siempre' }).first().click();
    await expect(
      message(anaPage, 'hola desde Luis').locator(`img[src*="/guild-avatars/"]`),
    ).toHaveCount(0);
  });

  await anaPage.context().close();
  await luisPage.context().close();
});
