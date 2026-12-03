import { DEVELOPER_TERMS_VERSION } from '@klang/shared';

import {
  application,
  compat,
  json,
  person,
  seedBot,
  seedBotMessage,
  snowflake,
  type AuthorizeInfo,
} from './utils/bots.js';
import { sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, WEB, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Bots in the web (Klang 0.0.25; docs/07, U8): the BOT tag wherever a bot's name shows, "Copy
 * ID" with the compatible id and the routes that take both, the managed role's lock, the
 * developer portal and its closed beta, installing a bot from its link and removing it from
 * Server settings › Integrations.
 *
 * The bot of the first tests is written in the database as an install leaves it (utils/bots.ts):
 * what the people's API and gateway send about it is the real thing. The rest goes through the
 * real internal API of bots (U5), with the test account in the beta (`bot_developers`), except one
 * case that's hard to set up (an installer without one of the permissions asked for), answered in
 * the browser with the contract's shapes.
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

async function serverOf(user: TestUser, name: string): Promise<{ id: string; channel: string }> {
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name },
  });
  const server = (await created.json()) as { id: string; channels: { id: string; type: string }[] };
  return { id: server.id, channel: server.channels.find((c) => c.type === 'text')?.id ?? '' };
}

const copied = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText());

test('the BOT tag in a message, the member list and the profile; Copy ID gives the compatible id; the role has a lock', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB });
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Con bot');
  const bot = seedBot(server.id, ana.id, 'Pinger');
  const messageId = seedBotMessage(server.id, server.channel, bot.id, 'pong');

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.channel}`);

  await test.step('the message carries the tag next to its author', async () => {
    const message = page.locator(`article[data-message-id="${messageId}"]`);
    await expect(message).toContainText('pong');
    await expect(message.locator('[data-bot-tag]')).toHaveText('Bot');
  });

  const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
  await test.step('the member list: the tag, no presence dot, with the connected ones', async () => {
    const row = members.getByRole('listitem').filter({ hasText: 'Pinger' });
    await expect(row.locator('[data-bot-tag]')).toBeVisible();
    // Never dimmed among the offline: it isn't in "Desconectados".
    const offline = members.getByRole('heading', { name: /Desconectados/ });
    if ((await offline.count()) > 0) {
      const offlineTop = (await offline.boundingBox())?.y ?? 0;
      const rowTop = (await row.boundingBox())?.y ?? 0;
      expect(rowTop).toBeLessThan(offlineTop);
    }
  });

  await test.step('right click › Copy ID: the compatible id', async () => {
    await members.getByRole('button', { name: /Pinger/ }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copiar el ID de usuario' }).click();
    await expect.poll(() => copied(page)).toBe(compat(bot.id));
    // A bot has no friendship: no "add friend" in its menu.
    await members.getByRole('button', { name: /Pinger/ }).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Añadir amigo' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  await test.step('its profile card says it too', async () => {
    await members.getByRole('button', { name: /Pinger/ }).click();
    const card = page.getByRole('dialog').filter({ hasText: 'Pinger' });
    await expect(card.locator('[data-bot-tag]')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('its managed role: a lock in the list, a card in the editor, no delete', async () => {
    await page.getByRole('button', { name: 'Con bot', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Roles', exact: true }).click();
    const roleButton = settings.getByRole('button', { name: /Pinger/ });
    await expect(roleButton.locator('[data-managed-lock]')).toBeVisible();
    await roleButton.click();
    await expect(settings.locator('[data-managed-role]')).toContainText('Es el rol de un bot');
    await expect(settings.getByRole('button', { name: 'Borrar el rol' })).toHaveCount(0);
    // Its permissions can still be changed.
    await expect(settings.getByRole('switch', { name: 'Escribir', exact: true })).toBeEnabled();
  });
});

test('a compatible id in the address, and a link in the shape bots build, lead to the same place', async ({
  page,
}) => {
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Enlaces');
  const bot = seedBot(server.id, ana.id, 'Enlazador');
  const messageId = seedBotMessage(server.id, server.channel, bot.id, 'aquí estoy');
  await signIn(page, ana);

  await page.goto(`/servers/${compat(server.id)}/${compat(server.channel)}`);
  await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/${server.channel}$`));
  await expect(page.getByLabel('Escribe un mensaje')).toBeVisible();

  await page.goto(`/channels/${compat(server.id)}/${compat(server.channel)}/${compat(messageId)}`);
  await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/${server.channel}$`));
  await expect(page.locator(`article[data-message-id="${messageId}"]`)).toBeVisible();
});

/** Into the bots' closed beta, as the staff panel does it (`bot_developers`). */
function joinBeta(user: TestUser): void {
  sql(
    `INSERT INTO bot_developers (user_id, note) VALUES (${user.id}, 'e2e') ON CONFLICT DO NOTHING;`,
  );
}

/** An app of `user`'s, through the real API (with the developer terms). */
async function createApp(user: TestUser, name: string): Promise<{ id: string; compatId: string }> {
  const ctx = await apiRequest.newContext();
  const response = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name, acceptTermsVersion: DEVELOPER_TERMS_VERSION },
  });
  expect(response.status()).toBe(201);
  const created = (await response.json()) as { application: { id: string; compatId: string } };
  return created.application;
}

test('the portal: outside the beta, Developers says how to join; inside, an app and its token once', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB });
  const ana = await registered('Ana');
  await signIn(page, ana);

  await test.step('outside the beta: Settings › Developers says it’s closed, and so does the portal', async () => {
    await page.goto('/settings/profile');
    const settings = page.getByRole('dialog');
    // There for everyone since 0.0.26, without the portal's way in.
    await settings.getByRole('tab', { name: 'Desarrolladores' }).click();
    await expect(settings.locator('[data-developers-closed]')).toContainText(
      'Los bots están en beta cerrada',
    );
    await expect(settings.getByRole('button', { name: 'Abrir el portal' })).toHaveCount(0);
    await page.goto('/developers');
    await expect(page.locator('[data-developers-closed]')).toContainText(
      'Los bots están en beta cerrada',
    );
  });

  joinBeta(ana);
  // The status is asked once per session: a new load asks again.
  await page.goto('/settings/profile');

  await test.step('inside: Settings › Developers leads to the portal', async () => {
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Desarrolladores' }).click();
    await settings.getByRole('button', { name: 'Abrir el portal' }).click();
    await expect(page).toHaveURL(/\/developers$/);
    await expect(page.getByRole('heading', { name: 'Crea tu primera aplicación' })).toBeVisible();
  });

  let id = '';
  let first = '';
  await test.step('creating one asks for the developer terms the first time', async () => {
    await page.getByRole('button', { name: 'Nueva aplicación' }).click();
    const dialog = page.getByRole('dialog', { name: 'Nueva aplicación' });
    await dialog.getByLabel('Nombre').fill('Klang');
    await dialog.getByLabel('Nombre').blur();
    await expect(
      dialog.getByText('El nombre de una aplicación no puede contener «Klang».'),
    ).toBeVisible();
    await dialog.getByLabel('Nombre').fill('Pinger');
    const create = dialog.getByRole('button', { name: 'Crear aplicación' });
    await expect(create).toBeDisabled();
    await expect(
      dialog.getByRole('link', { name: 'términos para desarrolladores' }),
    ).toHaveAttribute('href', '/legal/developers');
    await dialog.getByRole('checkbox').check();
    await create.click();
    await expect(page).toHaveURL(/\/developers\/\d+\?tab=bot$/);
    id = /\/developers\/(\d+)/.exec(page.url())?.[1] ?? '';
  });

  await test.step('the token shows once, with its warning and Copy', async () => {
    const token = page.locator('[data-token]');
    await expect(token).toHaveText(
      /^[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.klang_[A-Za-z0-9]{38}$/,
    );
    first = (await token.textContent()) ?? '';
    await expect(page.locator('[data-token-revealed]')).toContainText('No se volverá a ver');
    await page.getByRole('button', { name: 'Copiar el token' }).click();
    await expect(page.getByRole('button', { name: 'Copiado' })).toBeVisible();
    await expect.poll(() => copied(page)).toBe(first);
    await page.getByRole('button', { name: 'Ya lo he guardado' }).click();
    await expect(token).toHaveCount(0);
    await expect(page.getByText('Todavía no se ha usado.')).toBeVisible();
  });

  await test.step('leaving and coming back: the token is gone for good', async () => {
    await page.getByRole('button', { name: 'Volver a tus aplicaciones' }).click();
    await expect(page.locator(`[data-application="${id}"]`)).toContainText('Pinger');
    await page.locator(`[data-application="${id}"]`).click();
    await page.getByRole('tab', { name: 'Bot' }).click();
    await expect(page.locator('[data-token]')).toHaveCount(0);
  });

  await test.step('resetting it asks for the password and shows a new one once', async () => {
    await page.getByRole('button', { name: 'Restablecer token' }).click();
    const dialog = page.getByRole('dialog', { name: 'Restablecer el token' });
    await dialog.getByLabel('Tu contraseña').fill('una-contraseña-larga');
    await dialog.getByRole('button', { name: 'Restablecer token' }).click();
    const token = page.locator('[data-token]');
    await expect(token).toHaveText(/\.klang_/);
    expect(await token.textContent()).not.toBe(first);
  });

  await test.step('General: the app ID is the compatible one; Install builds the link', async () => {
    await page.getByRole('tab', { name: 'General' }).click();
    await expect(page.locator('[data-application-id]')).toHaveText(compat(id));
    await page.getByRole('tab', { name: 'Instalar' }).click();
    const link = page.locator('[data-install-link]');
    await expect(link).toContainText(
      `/oauth2/authorize?client_id=${compat(id)}&scope=bot&permissions=3072`,
    );
    await page.locator('[data-permission="kickMembers"]').click();
    await expect(link).toContainText(`permissions=${String(3072 + 2)}`);
  });
});

test('installing a bot from its link and removing it from Integrations, with its tag and its role', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  joinBeta(ana);
  const server = await serverOf(ana, 'Mi servidor');
  const app = await createApp(ana, 'Pinger');
  await signIn(page, ana);

  await test.step('the install screen: the bot, the server and what it asks for', async () => {
    await page.goto(`/oauth2/authorize?client_id=${app.compatId}&scope=bot&permissions=3072`);
    const card = page.locator('[data-authorize]');
    await expect(card.getByRole('heading', { name: /Pinger/ })).toBeVisible();
    await expect(card.locator('[data-bot-tag]')).toBeVisible();
    await expect(card.locator('select')).toHaveValue(server.id);
    await expect(card.locator('[data-permission="viewChannels"] input')).toBeChecked();
    await expect(card.locator('[data-permission="sendMessages"] input')).toBeChecked();
    await card.getByRole('button', { name: 'Autorizar' }).click();
    await expect(card.locator('[data-authorize-done]')).toContainText(
      'Pinger ya está en Mi servidor',
    );
    await card.getByRole('button', { name: 'Ir al servidor' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}`));
  });

  const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
  await test.step('it is a member, with its tag', async () => {
    const row = members.getByRole('listitem').filter({ hasText: 'Pinger' });
    await expect(row.locator('[data-bot-tag]')).toBeVisible();
  });

  await test.step('Integrations › Bots lists it; Remove takes it out with its role', async () => {
    await page.getByRole('button', { name: 'Mi servidor', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Roles', exact: true }).click();
    await expect(
      settings.getByRole('button', { name: /Pinger/ }).locator('[data-managed-lock]'),
    ).toBeVisible();
    await settings.getByRole('tab', { name: 'Integraciones' }).click();
    const row = settings.locator(`[data-guild-bot="${app.id}"]`);
    await expect(row).toContainText('Pinger');
    await expect(row.locator('[data-bot-tag]')).toBeVisible();
    await expect(row).toContainText('Lo añadió Ana');
    await expect(row).toContainText('Escribir');
    await expect(settings.locator('[data-bot-count]')).toHaveText('1 / 25');

    await row.getByRole('button', { name: 'Quitar a Pinger' }).click();
    const confirm = page.getByRole('dialog', { name: 'Quitar a Pinger' });
    await confirm.getByRole('button', { name: 'Quitar el bot' }).click();
    await expect(row).toHaveCount(0);
    await expect(settings.locator('[data-bot-count]')).toHaveText('0 / 25');
    await settings.getByRole('tab', { name: 'Roles', exact: true }).click();
    await expect(settings.getByRole('button', { name: /Pinger/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(members.getByRole('listitem').filter({ hasText: 'Pinger' })).toHaveCount(0);
  });
});

test('installing outside the beta says so', async ({ page }) => {
  const ana = await registered('Ana');
  joinBeta(ana);
  const app = await createApp(ana, 'Pinger');
  const luis = await registered('Luis');
  await signIn(page, luis);
  await page.goto(`/oauth2/authorize?client_id=${app.compatId}&scope=bot`);
  await expect(page.locator('[data-authorize-stopped]')).toContainText(
    'Añadir bots está en beta cerrada',
  );
});

test('the install screen: what you don’t have in that server can’t be ticked (the API’s answer, simulated)', async ({
  page,
}) => {
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Mi servidor');
  const id = snowflake();
  const bot = application(id, 'Pinger');
  const requested = (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 1n); // view, send, embed, kick
  const info: AuthorizeInfo = {
    application: {
      id,
      compatId: compat(id),
      name: 'Pinger',
      description: 'Contesta «pong» a «ping».',
      iconUrl: null,
      bot: bot.bot,
      owner: person(ana.id, 'Ana', ana.username),
      verified: false,
      guildLimitReached: false,
    },
    scopes: ['bot'],
    permissions: requested.toString(),
    guilds: [
      {
        id: server.id,
        name: 'Mi servidor',
        iconUrl: null,
        // Ana can't kick there (say): she can't give it.
        grantablePermissions: String((1n << 10n) | (1n << 11n) | (1n << 14n)),
        alreadyInstalled: false,
        botLimitReached: false,
      },
    ],
    guildId: null,
    disableGuildSelect: false,
  };
  const sent: { body: { permissions?: string; guildId?: string; clientId?: string } | null } = {
    body: null,
  };
  await page.route(new RegExp(`${API}/api/v1/oauth2/authorize`), async (route) => {
    if (route.request().method() === 'POST') {
      sent.body = route.request().postDataJSON() as typeof sent.body;
      await json(route, {}, 201);
      return;
    }
    expect(route.request().url()).toContain(`client_id=${compat(id)}`);
    await json(route, info);
  });

  await signIn(page, ana);
  await page.goto(
    `/oauth2/authorize?client_id=${compat(id)}&scope=bot&permissions=${String(requested)}`,
  );
  const card = page.locator('[data-authorize]');
  await expect(card.getByRole('heading', { name: /Pinger/ })).toBeVisible();
  await expect(card.locator('[data-bot-tag]')).toBeVisible();
  await expect(card).toContainText('Contesta «pong» a «ping».');
  // In our words, and what Ana doesn't have can't be ticked.
  await expect(card.locator('[data-permission="sendMessages"] input')).toBeChecked();
  await expect(card.locator('[data-permission="kickMembers"] input')).toBeDisabled();
  await expect(card.locator('[data-permission="kickMembers"]')).toContainText(
    'No lo tienes en este servidor',
  );
  // The one Klang doesn't have is said, quietly.
  await expect(card).toContainText('Además pide 1 permiso que Klang no tiene');
  await card.locator('[data-permission="viewChannels"]').click();
  await card.getByRole('button', { name: 'Autorizar' }).click();

  await expect(card.locator('[data-authorize-done]')).toContainText(
    'Pinger ya está en Mi servidor',
  );
  expect(sent.body).toMatchObject({ clientId: compat(id), guildId: server.id });
  // Send messages and the one without an equivalent; neither the unticked one nor kicking.
  expect(BigInt(sent.body?.permissions ?? '0')).toBe((1n << 11n) | (1n << 14n));
  await card.getByRole('button', { name: 'Ir al servidor' }).click();
  await expect(page).toHaveURL(new RegExp(`/servers/${server.id}`));
});

test('a new server’s @everyone uses app commands, a permission of its own (0.0.26)', async ({
  page,
}) => {
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Comandos');
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.channel}`);

  await page.getByRole('button', { name: 'Comandos', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Roles', exact: true }).click();
  await settings.getByRole('button', { name: /@everyone/ }).click();

  const commands = settings.getByRole('switch', { name: 'Usar comandos de apps', exact: true });
  const write = settings.getByRole('switch', { name: 'Escribir', exact: true });
  await expect(commands).toBeChecked();
  // Its own switch: turning it off leaves writing on.
  await commands.click();
  await expect(commands).not.toBeChecked();
  await expect(write).toBeChecked();
});
