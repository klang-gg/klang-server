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
 * Per-server nicknames (docs/02, nicknames), end to end: you set yours from the server menu
 * and the others see it right away on your messages and in the member list; a moderator
 * changes someone else's from their right click; AutoMod stops it with its rule; and in
 * another server the usual name stays.
 */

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

test('you set a nickname and the others see it right away, only in that server', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  const nicknames = await serverWith(ana, 'Apodos', [
    { user: ana, says: 'bienvenidos' },
    { user: luis, says: 'hola desde Luis' },
  ]);
  const other = await serverWith(ana, 'Otro', [{ user: luis, says: 'aquí soy Luis' }]);

  const luisPage = await tab(browser, luis, `/servers/${nicknames.id}/${nicknames.general}`);
  const anaPage = await tab(browser, ana, `/servers/${nicknames.id}/${nicknames.general}`);
  await expect(
    message(anaPage, 'hola desde Luis').getByRole('button', { name: 'Luis', exact: true }),
  ).toBeVisible();
  await expect(members(anaPage).getByRole('button', { name: /Luis/ })).toBeVisible();

  await test.step('Luis sets it from the server menu', async () => {
    await luisPage.getByRole('button', { name: 'Apodos', exact: true }).click();
    await luisPage.getByRole('menuitem', { name: 'Cambiar apodo' }).click();
    const dialog = luisPage.getByRole('dialog', { name: 'Cambiar apodo' });
    await expect(dialog.getByText('Solo se ve en Apodos.', { exact: false })).toBeVisible();
    const field = dialog.getByRole('textbox', { name: 'Apodo' });
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('placeholder', 'Luis');
    // Without changes nothing is saved.
    await expect(dialog.getByRole('button', { name: 'Guardar' })).toBeDisabled();
    // And without a nickname there's no "Remove nickname".
    await expect(dialog.getByRole('button', { name: 'Quitar apodo' })).toHaveCount(0);

    await field.fill('a'.repeat(33));
    await expect(dialog.getByText('33/32')).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveText('Como mucho, 32 caracteres.');
    await expect(dialog.getByRole('button', { name: 'Guardar' })).toBeDisabled();

    await field.fill('  El Luis ');
    await expect(dialog.getByText('7/32')).toBeVisible();
    // The preview: the nickname and, below, their usual name.
    const preview = dialog.getByRole('group', { name: 'Vista previa' });
    await expect(preview.getByText('El Luis', { exact: true })).toBeVisible();
    await expect(preview.getByText('Luis', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog).toHaveCount(0);
  });

  await test.step('Ana already sees it on his message and in the member list', async () => {
    await expect(
      message(anaPage, 'hola desde Luis').getByRole('button', { name: 'El Luis', exact: true }),
    ).toBeVisible();
    await expect(members(anaPage).getByRole('button', { name: /El Luis/ })).toBeVisible();
    // And Luis, on his own screen.
    await expect(
      message(luisPage, 'hola desde Luis').getByRole('button', { name: 'El Luis', exact: true }),
    ).toBeVisible();
  });

  await test.step('in his profile for this server: the nickname, and below his name and username', async () => {
    await members(anaPage)
      .getByRole('button', { name: /El Luis/ })
      .click();
    const profile = anaPage.getByRole('dialog');
    await expect(profile.getByRole('heading', { name: 'El Luis' })).toBeVisible();
    await expect(profile.getByText('Luis', { exact: true })).toBeVisible();
    await expect(profile.getByText(luis.username, { exact: true })).toBeVisible();
    await anaPage.keyboard.press('Escape');
    await expect(profile).toHaveCount(0);
  });

  await test.step('when mentioning him, the suggestion carries the nickname', async () => {
    const composer = anaPage.getByRole('textbox', { name: 'Escribe un mensaje' });
    await composer.click();
    await composer.pressSequentially('@El');
    await expect(anaPage.getByRole('option', { name: /El Luis/ })).toBeVisible();
    await anaPage.keyboard.press('Escape');
  });

  await test.step('in another server he is still Luis', async () => {
    await anaPage.goto(`/servers/${other.id}/${other.general}`);
    await expect(
      message(anaPage, 'aquí soy Luis').getByRole('button', { name: 'Luis', exact: true }),
    ).toBeVisible();
    await expect(members(anaPage).getByRole('button', { name: /Luis/ })).toBeVisible();
    await expect(anaPage.getByText('El Luis')).toHaveCount(0);
  });

  await anaPage.context().close();
  await luisPage.context().close();
});

test("a moderator changes someone else's nickname; not the owner's, and AutoMod stops what isn't allowed", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const marta = await createUser(await apiRequest.newContext(), 'Marta');
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  const server = await serverWith(ana, 'Moderado', [
    { user: marta, says: 'soy la moderadora' },
    { user: luis, says: 'hola desde Luis' },
  ]);
  const role = (await call(ana, 'post', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Mods',
    permissions: (1n << 26n).toString(),
  })) as { id: string };
  await call(ana, 'put', `/api/v1/guilds/${server.id}/members/${marta.id}/roles/${role.id}`);
  await call(ana, 'post', `/api/v1/guilds/${server.id}/automod/rules`, {
    name: 'Palabrotas',
    type: 'keyword',
    config: { keywords: ['tonto'], allow: [] },
    actions: [{ type: 'block' }],
    exemptRoleIds: [],
    exemptChannelIds: [],
  });

  const path = `/servers/${server.id}/${server.general}`;
  const martaPage = await tab(browser, marta, path);
  const luisPage = await tab(browser, luis, path);

  await test.step("Marta (Manage nicknames) changes Luis's from his right click", async () => {
    await members(martaPage).getByRole('button', { name: /Luis/ }).click({ button: 'right' });
    await martaPage.getByRole('menuitem', { name: 'Cambiar apodo' }).click();
    const dialog = martaPage.getByRole('dialog', { name: 'Cambiar el apodo de Luis' });
    const field = dialog.getByRole('textbox', { name: 'Apodo' });

    // AutoMod also checks nicknames: it says so below the field, with its rule.
    await field.fill('El tonto');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(
      'Este servidor no permite ese apodo (regla «Palabrotas»). Prueba con otro.',
    );

    await field.fill('Novato');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog).toHaveCount(0);
  });

  await test.step('Luis sees it right away in the list and on his messages', async () => {
    await expect(members(luisPage).getByRole('button', { name: /Novato/ })).toBeVisible();
    await expect(
      message(luisPage, 'hola desde Luis').getByRole('button', { name: 'Novato', exact: true }),
    ).toBeVisible();
  });

  await test.step("the owner's can't be changed, and Luis can't change anyone else's", async () => {
    await members(martaPage).getByRole('button', { name: /Ana/ }).click({ button: 'right' });
    await expect(martaPage.getByRole('menuitem', { name: 'Ver el perfil' })).toBeVisible();
    await expect(martaPage.getByRole('menuitem', { name: 'Cambiar apodo' })).toHaveCount(0);
    await martaPage.keyboard.press('Escape');

    await members(luisPage).getByRole('button', { name: /Marta/ }).click({ button: 'right' });
    await expect(luisPage.getByRole('menuitem', { name: 'Ver el perfil' })).toBeVisible();
    await expect(luisPage.getByRole('menuitem', { name: 'Cambiar apodo' })).toHaveCount(0);
    await luisPage.keyboard.press('Escape');
  });

  await test.step('Marta removes it and he is Luis again', async () => {
    await members(martaPage)
      .getByRole('button', { name: /Novato/ })
      .click({ button: 'right' });
    await martaPage.getByRole('menuitem', { name: 'Cambiar apodo' }).click();
    const dialog = martaPage.getByRole('dialog', { name: 'Cambiar el apodo de Luis' });
    await expect(dialog.getByRole('textbox', { name: 'Apodo' })).toHaveValue('Novato');
    await dialog.getByRole('button', { name: 'Quitar apodo' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(members(luisPage).getByRole('button', { name: /Novato/ })).toHaveCount(0);
    await expect(
      message(luisPage, 'hola desde Luis').getByRole('button', { name: 'Luis', exact: true }),
    ).toBeVisible();
  });

  await test.step('it stays in the audit log', async () => {
    const auditLog = (await call(ana, 'get', `/api/v1/guilds/${server.id}/audit-logs`)) as {
      action: string;
      targetId: string;
      changes: Record<string, unknown>;
    }[];
    const luisEntries = auditLog.filter(
      (e) => e.action === 'member_update' && e.targetId === luis.id,
    );
    expect(luisEntries.map((e) => e.changes['nick'])).toEqual([
      { before: 'Novato', after: null },
      { before: null, after: 'Novato' },
    ]);
  });

  await martaPage.context().close();
  await luisPage.context().close();
});
