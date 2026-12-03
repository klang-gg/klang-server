import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/** Creating servers requires a registered account (docs/00): Ana registers hers. */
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
  if (!response.ok()) throw new Error(`Could not register (HTTP ${String(response.status())}).`);
}

/**
 * A server end to end, through the interface and with two people at once.
 *
 * Create, invite, join through the link, mention with autocomplete and close a channel: what's
 * checked is that each step shows in the other tab without reloading, which is what makes a
 * server feel alive.
 */
test('create a server, invite, mention and close a channel', async ({ browser }) => {
  test.setTimeout(90_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');

  const anaPage = await browser.newPage();
  const luisPage = await browser.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);

  await test.step('Ana creates the server from the rail', async () => {
    await anaPage.goto('/messages');
    await anaPage.getByRole('button', { name: 'Añadir un servidor' }).click();
    await anaPage.getByLabel('Nombre del servidor').fill('La peña');
    await anaPage.getByRole('button', { name: 'Crear servidor' }).click();

    // It goes straight into the entry channel.
    await expect(anaPage.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  });

  await test.step('and a new channel', async () => {
    await anaPage
      .getByRole('button', { name: /La peña/ })
      .first()
      .click();
    await anaPage.getByRole('menuitem', { name: 'Crear canal' }).click();
    await anaPage.getByLabel('Nombre del canal').fill('Planes del finde');
    await anaPage.getByRole('button', { name: 'Crear canal' }).click();

    // Text channels are written without spaces or capitals.
    await expect(
      anaPage.getByRole('heading', { level: 1, name: 'planes-del-finde' }),
    ).toBeVisible();
  });

  let link = '';
  await test.step('Ana invites and Luis joins through the link', async () => {
    await anaPage
      .getByRole('button', { name: /La peña/ })
      .first()
      .click();
    await anaPage.getByRole('menuitem', { name: 'Invitar gente' }).click();

    const field = anaPage.getByLabel('Enlace de invitación');
    await expect(field).toHaveValue(/\/invite\/[a-z0-9]{8}$/, { timeout: 10_000 });
    link = await field.inputValue();
    await anaPage.keyboard.press('Escape');

    await luisPage.goto(new URL(link).pathname);
    await expect(luisPage.getByRole('heading', { name: 'La peña' })).toBeVisible();
    await luisPage.getByRole('button', { name: 'Aceptar la invitación' }).click();

    await expect(luisPage.getByRole('link', { name: 'La peña' })).toBeVisible();
    await expect(luisPage.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  });

  await test.step('Luis mentions Ana with autocomplete, and it counts for her', async () => {
    // Ana goes to her direct messages: the mention has to notify her in the rail.
    await anaPage.getByRole('link', { name: 'Mensajes directos' }).click();

    const field = luisPage.getByLabel('Escribe un mensaje');
    await field.pressSequentially('Oye @An');
    await luisPage.getByRole('option', { name: /Ana/ }).click();
    await field.pressSequentially('¿vienes?');
    await luisPage.getByRole('button', { name: 'Enviar' }).click();

    // In the message the name shows, not the number.
    await expect(luisPage.getByText('@Ana', { exact: true })).toBeVisible();

    await expect(anaPage.getByLabel('1 mención')).toBeVisible({ timeout: 10_000 });
  });

  await test.step("Ana reorders with the keyboard and Luis's order changes", async () => {
    await anaPage.getByRole('link', { name: 'La peña' }).click();
    const luisChannels = luisPage
      .getByRole('navigation', { name: 'Canales de La peña' })
      .getByRole('link');
    await expect(luisChannels.first()).toHaveAccessibleName(/^general/);

    // By the handle, with the keyboard: Space picks up, the arrow moves up one slot and Space
    // drops. No mouse, which is exactly what has to be possible.
    // Between keys we wait for what a screen reader would hear: that it's been picked up and
    // where it is. On picking it up, @dnd-kit measures where each row is on the next frame; a
    // person takes much longer than that between keys, but the test doesn't, so two frames
    // are let through before the arrow.
    const handle = anaPage.getByRole('button', { name: 'Mover #planes-del-finde' });
    await handle.focus();
    await anaPage.keyboard.press('Space');
    await expect(handle).toHaveAttribute('aria-pressed', 'true');
    await anaPage.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }),
    );
    await anaPage.keyboard.press('ArrowUp');
    await expect(anaPage.getByText(/#planes-del-finde irá antes de #general/)).toBeAttached();
    await anaPage.keyboard.press('Space');

    await expect(luisChannels.first()).toHaveAccessibleName(/^planes-del-finde/, {
      timeout: 10_000,
    });
  });

  await test.step('when a channel is closed to him, it disappears for Luis without reloading', async () => {
    await luisPage.getByRole('link', { name: /planes-del-finde/ }).waitFor();

    await anaPage.getByRole('link', { name: 'La peña' }).click();
    // The channel's actions show on hover, as for anyone.
    await anaPage.getByRole('link', { name: /planes-del-finde/ }).hover();
    await anaPage.getByRole('button', { name: 'Editar #planes-del-finde' }).click();
    await anaPage.getByRole('tab', { name: 'Permisos' }).click();
    await anaPage
      .getByRole('radiogroup', { name: 'Ver canales' })
      .getByRole('radio', { name: 'Denegar' })
      .click();
    await anaPage.keyboard.press('Escape');

    await expect(luisPage.getByRole('link', { name: /planes-del-finde/ })).toBeHidden({
      timeout: 10_000,
    });
    // Ana is the owner: nothing is closed to her.
    await expect(anaPage.getByRole('link', { name: /planes-del-finde/ })).toBeVisible();
  });
});

/**
 * Moving channels into and out of categories, and whole categories.
 *
 * With the keyboard, which is deterministic: each step is confirmed with what a screen reader
 * would hear ("will go inside…", "will go outside…") before dropping, which is exactly what has to
 * be clear visually too.
 */
test('a channel lands inside or just outside the last category, and categories move', async ({
  page,
}) => {
  test.setTimeout(60_000);

  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await register(ctx, ana, 'Ana');
  const asAna = async (path: string, data: object) => {
    const response = await ctx.post(`${API}${path}`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data,
    });
    return (await response.json()) as { id: string };
  };

  //   general
  //   CHARLA
  //     memes
  //   VOZ
  //     sala
  const server = await asAna('/api/v1/guilds', { name: 'Ordenado' });
  const create = (body: object) => asAna(`/api/v1/guilds/${server.id}/channels`, body);
  const chat = await create({ type: 'category', name: 'Charla' });
  const voice = await create({ type: 'category', name: 'Voz' });
  await create({ type: 'text', name: 'memes', parentId: chat.id });
  await create({ type: 'text', name: 'sala', parentId: voice.id });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);
  const nav = page.getByRole('navigation', { name: 'Canales de Ordenado' });
  await expect(nav.getByRole('link', { name: /sala/ })).toBeVisible();

  const twoFrames = () =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }),
    );
  const hears = (text: RegExp) => expect(page.getByText(text)).toBeAttached();

  await test.step('#memes goes down to the end of VOZ, and with the left arrow it ends up outside', async () => {
    await nav.getByRole('button', { name: 'Mover #memes' }).focus();
    await page.keyboard.press('Space');
    await twoFrames();

    await page.keyboard.press('ArrowDown');
    await hears(/#memes irá dentro de la categoría Voz, antes de #sala/);
    await page.keyboard.press('ArrowDown');
    await hears(/#memes irá dentro de la categoría Voz, al final/);
    await page.keyboard.press('ArrowLeft');
    await hears(/#memes irá fuera de las categorías, al final/);
    await page.keyboard.press('Space');

    // Last in the list, and outside VOZ's section.
    await expect(nav.getByRole('link').last()).toHaveAccessibleName(/^memes/);
    await expect(
      nav.locator('section', { hasText: 'Voz' }).getByRole('link', { name: /memes/ }),
    ).toHaveCount(0);
  });

  await test.step('VOZ goes above CHARLA with its channels', async () => {
    await nav.getByRole('button', { name: 'Mover la categoría Voz' }).focus();
    await page.keyboard.press('Space');
    await twoFrames();

    await page.keyboard.press('ArrowUp');
    await hears(/la categoría Voz irá antes de la categoría Charla/);
    await page.keyboard.press('Space');

    await expect(nav.locator('section').first()).toContainText('Voz');
    await expect(
      nav.locator('section', { hasText: 'Voz' }).getByRole('link', { name: /sala/ }),
    ).toBeVisible();
  });

  await test.step('and everything stays the same after reloading: the server saved it', async () => {
    await page.reload();
    await expect(nav.getByRole('link', { name: /sala/ })).toBeVisible();
    await expect(nav.locator('section').first()).toContainText('Voz');
    await expect(nav.getByRole('link').last()).toHaveAccessibleName(/^memes/);
  });
});

/** Clicking a mention opens that person's profile, with their roles in the server. */
test("a mention opens their profile card, with that person's roles here", async ({ page }) => {
  test.setTimeout(60_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');

  const call = async (
    ctx: APIRequestContext,
    user: TestUser,
    method: string,
    path: string,
    data?: object,
  ) => {
    const response = await ctx.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(data === undefined ? {} : { data }),
    });
    const text = await response.text();
    return (text === '' ? {} : JSON.parse(text)) as {
      id: string;
      code: string;
      channels: { id: string }[];
    };
  };

  const server = await call(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con roles' });
  const general = server.channels[0]?.id ?? '';
  const { code } = await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await call(cb, luis, 'POST', `/api/v1/invites/${code}`);

  // A new role is born at the bottom (docs/02, roles): the first one created ends up on top.
  const veteran = await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Veterano',
    color: 0xf59e0b,
  });
  const moderation = await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Moderación',
    color: 0x3b82f6,
  });
  for (const role of [moderation, veteran]) {
    await call(ca, ana, 'PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role.id}`);
  }
  await call(ca, ana, 'POST', `/api/v1/channels/${general}/messages`, {
    content: `Bienvenido, <@${luis.id}>`,
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  const mention = page.getByRole('button', { name: /Ver el perfil de Luis/ });
  await mention.click();

  // The profile card, next to the mention (docs/08), with his roles here.
  const profile = page.getByRole('dialog', { name: 'Perfil de Luis' });
  await expect(profile.getByRole('heading', { name: 'Luis' })).toBeVisible();
  const roles = profile.getByRole('list', { name: 'Roles en Con roles' });
  await expect(roles.getByRole('listitem')).toHaveText(['Veterano', 'Moderación']);
});

/**
 * The page never scrolls, only what's inside the app. A channel list taller than the window
 * (with zoom it happens quickly) stretched the document: the drag announcement, which is
 * `sr-only` and therefore absolute, was placed relative to the page at the end of the list,
 * and you could scroll down beyond the app.
 */
test("a channel list taller than the window doesn't let you scroll beyond the app", async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await register(ctx, ana, 'Ana');
  const headers = { ...ORIGIN, cookie: ana.cookie };
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Largo' } })
  ).json()) as { id: string };
  for (let i = 0; i < 14; i++) {
    await ctx.post(`${API}/api/v1/guilds/${server.id}/channels`, {
      headers,
      data: { type: 'text', name: `canal-${String(i)}` },
    });
  }

  await signIn(page, ana);
  await page.setViewportSize({ width: 1200, height: 450 });
  await page.goto(`/servers/${server.id}`);
  const nav = page.getByRole('navigation', { name: 'Canales de Largo' });
  await expect(nav.getByRole('link', { name: /canal-13/ })).toBeAttached();

  // Something placed relative to the page well below the window, as the announcement was.
  await nav.evaluate((list) => {
    const announcement = document.createElement('p');
    announcement.className = 'sr-only';
    announcement.style.top = '2000px';
    list.appendChild(announcement);
  });
  const height = await page.evaluate(() => ({
    document: document.documentElement.scrollHeight,
    window: document.documentElement.clientHeight,
  }));
  expect(height.document).toBe(height.window);
});
