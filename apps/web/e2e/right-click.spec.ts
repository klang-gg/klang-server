import { toCompatId } from '@klang/shared';

import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type Locator,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, WEB, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Right click (docs/08, right-click menus): on a person, a channel, a server in the rail and a
 * message, its menu shows up, with what **that** person can do. Whoever manages nothing
 * doesn't see "Kick" or "Server settings"; the owner doesn't see "Leave server". And what's
 * picked works: copying the ID, marking as read, leaving the server.
 */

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

async function call(
  user: TestUser,
  method: 'post' | 'get',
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

/** A tab with its session and with permission to read what's copied. */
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

async function copied(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

const menu = (page: Page): Locator => page.getByRole('menu');

test('right-click menus depend on permissions, and what is picked works', async ({ browser }) => {
  test.setTimeout(120_000);

  const ana = await registered('Ana');
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  const server = (await call(ana, 'post', '/api/v1/guilds', { name: 'Clic' })) as {
    id: string;
  };
  const view = (await call(ana, 'get', `/api/v1/guilds/${server.id}`)) as {
    channels: { id: string; name: string; type: string }[];
  };
  const general = view.channels.find((c) => c.type === 'text');
  if (!general) throw new Error('The server has no text channel');
  const other = (await call(ana, 'post', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'otro',
  })) as { id: string };
  const invite = (await call(ana, 'post', `/api/v1/channels/${general.id}/invites`, {})) as {
    code: string;
  };
  await call(luis, 'post', `/api/v1/invites/${invite.code}`);
  await call(ana, 'post', `/api/v1/channels/${general.id}/messages`, { content: 'hola, Luis' });

  const anaPage = await tab(browser, ana);
  const luisPage = await tab(browser, luis);
  await anaPage.goto(`/servers/${server.id}/${general.id}`);
  await luisPage.goto(`/servers/${server.id}/${general.id}`);
  const membersOf = (page: Page) =>
    page.getByRole('complementary', { name: 'Miembros del servidor' });

  await test.step('members: without permissions there is no moderating; with them, there is', async () => {
    await membersOf(luisPage).getByRole('button', { name: /Ana/ }).click({ button: 'right' });
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Enviar un mensaje' })).toBeVisible();
    await expect(menu(luisPage).getByRole('menuitem', { name: /Expulsar/ })).toHaveCount(0);
    await expect(menu(luisPage).getByRole('menuitem', { name: /Banear/ })).toHaveCount(0);
    await menu(luisPage).getByRole('menuitem', { name: 'Copiar el ID de usuario' }).click();
    await expect(menu(luisPage)).toHaveCount(0);
    // The compatible id (docs/12, 11.1, N8): what a bot or a webhook takes.
    await expect.poll(() => copied(luisPage)).toBe(toCompatId(BigInt(ana.id)).toString());
    // And a toast says so, which goes away on its own (docs/08, toasts).
    const toast = luisPage.getByRole('status').filter({ hasText: 'ID copiado' });
    await expect(toast).toBeVisible();
    await expect(toast).toBeHidden({ timeout: 5_000 });

    // No three-dot button on hover: the menu is on the right click.
    await expect(membersOf(anaPage).getByRole('button', { name: 'Opciones de Luis' })).toBeHidden();
    const luisRow = membersOf(anaPage).getByRole('button', { name: /Luis/ });
    const box = await luisRow.boundingBox();
    const click = { x: 40, y: 10 };
    await luisRow.click({ button: 'right', position: click });
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Expulsar a Luis' })).toBeVisible();
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Banear a Luis' })).toBeVisible();
    // In the right-hand list the menu opens to the left of and below the click.
    const menuBox = await menu(anaPage).boundingBox();
    expect(box).not.toBeNull();
    expect(menuBox).not.toBeNull();
    if (box && menuBox) {
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(box.x + click.x + 1);
      expect(menuBox.y).toBeGreaterThanOrEqual(box.y + click.y);
    }
    await anaPage.keyboard.press('Escape');
    await expect(menu(anaPage)).toHaveCount(0);
  });

  await test.step('with the keyboard: Shift+F10 from the row opens the same menu', async () => {
    await membersOf(anaPage).getByRole('button', { name: /Luis/ }).focus();
    await anaPage.keyboard.press('Shift+F10');
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Ver el perfil' })).toBeFocused();
    await anaPage.keyboard.press('Escape');
  });

  await test.step('channels: copy the link for everyone; edit and delete, only whoever manages', async () => {
    const channelOf = (page: Page) =>
      page
        .getByRole('navigation', { name: 'Canales de Clic' })
        .getByRole('link', { name: /^general/ });
    await channelOf(luisPage).click({ button: 'right' });
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Editar el canal' })).toHaveCount(0);
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Borrar el canal' })).toHaveCount(0);
    await menu(luisPage).getByRole('menuitem', { name: 'Copiar el enlace' }).click();
    await expect.poll(() => copied(luisPage)).toBe(`${WEB}/servers/${server.id}/${general.id}`);

    await channelOf(anaPage).click({ button: 'right' });
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Editar el canal' })).toBeVisible();
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Borrar el canal' })).toBeVisible();
    await anaPage.keyboard.press('Escape');
  });

  await test.step('messages: reply and react for everyone; delete, the author', async () => {
    const messageOf = (page: Page) => page.locator('article', { hasText: 'hola, Luis' });
    await messageOf(luisPage).click({ button: 'right' });
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Responder' })).toBeVisible();
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Borrar mensaje' })).toHaveCount(0);
    await menu(luisPage).getByRole('menuitem', { name: 'Añadir reacción' }).click();
    await luisPage.getByRole('menuitem', { name: 'Reaccionar con 👍' }).click();
    await expect(messageOf(anaPage).getByRole('button', { name: /👍/ })).toBeVisible({
      timeout: 10_000,
    });

    await messageOf(anaPage).click({ button: 'right' });
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Editar mensaje' })).toBeVisible();
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Borrar mensaje' })).toBeVisible();
    await anaPage.keyboard.press('Escape');

    // The author's name opens the person's menu, not the message's.
    await messageOf(luisPage).getByRole('button', { name: 'Ana', exact: true }).click({
      button: 'right',
    });
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Mencionar' })).toBeVisible();
    await menu(luisPage).getByRole('menuitem', { name: 'Mencionar' }).click();
    await expect(luisPage.getByLabel('Escribe un mensaje')).toHaveValue('@Ana ');
  });

  await test.step("in a text field the browser's menu stays", async () => {
    const untouched = await luisPage.getByLabel('Escribe un mensaje').evaluate((field) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      return !event.defaultPrevented;
    });
    expect(untouched).toBe(true);
    await expect(menu(luisPage)).toHaveCount(0);
  });

  const iconOf = (page: Page) =>
    page.getByRole('navigation', { name: 'Servidores' }).getByRole('link', { name: 'Clic' });

  await test.step('rail: settings only for whoever manages; mark as read works', async () => {
    await iconOf(anaPage).click({ button: 'right' });
    await expect(
      menu(anaPage).getByRole('menuitem', { name: 'Ajustes del servidor' }),
    ).toBeVisible();
    // The owner can't leave.
    await expect(menu(anaPage).getByRole('menuitem', { name: 'Salir del servidor' })).toHaveCount(
      0,
    );
    await anaPage.keyboard.press('Escape');

    // Luis goes to his direct messages and Ana writes in `#otro`: it shows as unread to him.
    await luisPage.goto('/messages');
    await call(ana, 'post', `/api/v1/channels/${other.id}/messages`, { content: 'por aquí' });
    await iconOf(luisPage).click({ button: 'right' });
    await expect(
      menu(luisPage).getByRole('menuitem', { name: 'Ajustes del servidor' }),
    ).toHaveCount(0);
    const saved = luisPage.waitForResponse(
      (r) =>
        r.url().endsWith('/users/@me/read-states') &&
        r.ok() &&
        (r.request().postData() ?? '').includes(other.id),
    );
    await menu(luisPage).getByRole('menuitem', { name: 'Marcar como leído' }).click();
    await saved;

    // Read for the server too: after reloading there's still nothing pending.
    await luisPage.reload();
    await iconOf(luisPage).click({ button: 'right' });
    await expect(
      menu(luisPage).getByRole('menuitem', { name: 'Salir del servidor' }),
    ).toBeVisible();
    await expect(menu(luisPage).getByRole('menuitem', { name: 'Marcar como leído' })).toHaveCount(
      0,
    );
  });

  await test.step('leaving the server from the rail, with confirmation', async () => {
    await menu(luisPage).getByRole('menuitem', { name: 'Salir del servidor' }).click();
    await luisPage.getByRole('dialog').getByRole('button', { name: 'Salir del servidor' }).click();
    await expect(iconOf(luisPage)).toHaveCount(0, { timeout: 10_000 });
    await expect(membersOf(anaPage).getByRole('button', { name: /Luis/ })).toHaveCount(0, {
      timeout: 10_000,
    });
  });
});

test("a role's ID, from its right click in Server settings › Roles", async ({ browser }) => {
  const ana = await registered('Ana');
  const server = (await call(ana, 'post', '/api/v1/guilds', { name: 'Con roles' })) as {
    id: string;
    systemChannelId: string;
  };
  const role = (await call(ana, 'post', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Moderación',
  })) as { id: string };

  const page = await tab(browser, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await page.getByRole('button', { name: 'Con roles', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Roles', exact: true }).click();

  // The compatible id (docs/12, 11.1, N8), as with people, channels and servers.
  await settings.locator(`[data-role-row="${role.id}"]`).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Copiar el ID del rol' }).click();
  await expect(menu(page)).toHaveCount(0);
  await expect.poll(() => copied(page)).toBe(toCompatId(BigInt(role.id)).toString());
  await expect(page.getByRole('status').filter({ hasText: 'ID copiado' })).toBeVisible();

  // @everyone copies the server's id: it's how bots know it. And with the keyboard.
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await settings.getByRole('button', { name: '@everyone' }).focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu(page).getByRole('menuitem', { name: 'Copiar el ID del rol' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => copied(page)).toBe(toCompatId(BigInt(server.id)).toString());
  // The settings stay open: the menu closed only itself.
  await expect(settings.getByRole('tab', { name: 'Roles', exact: true })).toBeVisible();
});
