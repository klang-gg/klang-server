import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { ComponentType, MessageFlag } from '@klang/shared';

import { seedBot } from './utils/bots.js';
import { registered, seedComponentsMessage, serverOf } from './utils/components.js';
import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Search, pin and the right column of a DM (October 2026), through the
 * interface: what is typed, what is picked and where it leads.
 */

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<TestUser> {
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
  return { ...user, username: `e2e${suffix}` };
}

/** Send through the API, waiting if the channel's 5-every-5-s limit kicks in. */
async function send(
  ctx: APIRequestContext,
  user: TestUser,
  channel: string,
  content: string,
): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await ctx.post(`${API}/api/v1/channels/${channel}/messages`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: { content },
    });
    if (response.status() !== 429) return ((await response.json()) as { id: string }).id;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error('The message limit did not clear.');
}

function searchField(page: Page) {
  return page.getByRole('combobox', { name: /^Buscar/ });
}

test('search with filters in a DM and jump to an old message', async ({ page, playwright }) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);
  // 400 earlier messages: the one searched for is far from what loads on entering.
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@klang/db',
      'run',
      'seed',
      '--',
      '--channel',
      dm.channelId,
      '--guild',
      dm.guildId,
      '--authors',
      `${ana.id},${luis.id}`,
      '--count',
      '400',
    ],
    { cwd: join(process.cwd(), '..', '..'), stdio: 'pipe', shell: true },
  );
  await send(cl, luis, dm.channelId, 'Te mando la canción luego');

  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  await expect(page.locator('article', { hasText: 'Te mando la canción luego' })).toBeVisible();

  await test.step('on focus the filters show up; de: autocompletes and becomes a chip', async () => {
    await searchField(page).click();
    await expect(page.getByRole('option', { name: /De un usuario específico/ })).toBeVisible();
    await page.getByRole('option', { name: /De un usuario específico/ }).click();
    await expect(searchField(page)).toHaveValue('de:');
    await searchField(page).pressSequentially('an');
    await expect(page.getByRole('option', { name: /Ana/ })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Quitar el filtro De: Ana' })).toBeVisible();
    await expect(searchField(page)).toHaveValue('');
  });

  await test.step('searches without accents and highlights what is found', async () => {
    // The seed: `mándame una captura cuando puedas (11)` is Ana's, and it's the only one.
    await searchField(page).pressSequentially('captura 11');
    await page.keyboard.press('Enter');
    const results = page.getByRole('complementary', { name: 'Resultados de la búsqueda' });
    await expect(results.getByRole('status')).toHaveText('1 resultado');
    await expect(results.locator('mark', { hasText: 'captura' })).toBeVisible();
    // The profile is gone: the search takes its column.
    await expect(page.getByRole('complementary', { name: /Perfil de Luis/ })).toBeHidden();
  });

  await test.step('the keyboard reaches the result, and Enter jumps to it', async () => {
    const result = page
      .getByRole('complementary', { name: 'Resultados de la búsqueda' })
      .getByRole('button', { name: 'Ir al mensaje de Ana' });
    await result.focus();
    await page.keyboard.press('Enter');
    const row = page.locator('article', { hasText: 'mándame una captura cuando puedas (11)' });
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/flash/);
    await expect(page.getByRole('button', { name: 'Ir a lo más reciente' })).toBeVisible();
  });

  await test.step("what's typed by hand works too, and what isn't understood is said", async () => {
    await searchField(page).fill('tiene:fotones');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText('No sé buscar «fotones»');
  });

  await test.step('the history remembers the search and is cleared', async () => {
    await searchField(page).fill('');
    await page.keyboard.press('Backspace');
    await expect(page.getByRole('option', { name: /de:Ana captura 11/ })).toBeVisible();
    await page.getByRole('button', { name: 'Borrar el historial' }).click();
    await expect(page.getByRole('option', { name: /de:Ana captura 11/ })).toBeHidden();
  });

  await test.step('closing the search brings back the profile', async () => {
    await page.getByRole('button', { name: 'Cerrar la búsqueda' }).click();
    await expect(page.getByRole('complementary', { name: /Perfil de Luis/ })).toBeVisible();
  });
});

test('the search box keyboard: Enter searches, the arrows pick', async ({ page, playwright }) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);
  await send(cl, luis, dm.channelId, 'Mira esto: https://ejemplo.com/receta');
  await send(ca, ana, dm.channelId, 'Luego la miro, sin enlaces');

  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  await expect(page.locator('article', { hasText: 'Luego la miro' })).toBeVisible();
  const field = searchField(page);
  const highlighted = page.locator('[role="option"][aria-selected="true"]');

  await test.step("the filters and the history aren't highlighted", async () => {
    await field.click();
    await expect(page.getByRole('option', { name: /De un usuario específico/ })).toBeVisible();
    await expect(highlighted).toHaveCount(0);
    await expect(page.getByText(/Enter busca/)).toBeVisible();
    // With everything empty, Enter doesn't add any filter.
    await page.keyboard.press('Enter');
    await expect(field).toHaveValue('');
    await expect(page.getByRole('button', { name: /^Quitar el filtro/ })).toHaveCount(0);
  });

  await test.step('a half-typed filter is highlighted, and Enter completes it', async () => {
    await field.pressSequentially('tiene:');
    await expect(highlighted).toHaveText(/enlace/);
    await expect(page.getByText(/Enter o Tab eligen/)).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('button', { name: 'Quitar el filtro Tiene: enlace' }),
    ).toBeVisible();
    await expect(field).toHaveValue('');
  });

  await test.step("with the chip and the field empty, Enter searches (it doesn't add de:)", async () => {
    await expect(highlighted).toHaveCount(0);
    await page.keyboard.press('Enter');
    const results = page.getByRole('complementary', { name: 'Resultados de la búsqueda' });
    await expect(results.getByRole('status')).toHaveText('1 resultado');
    await expect(results).toContainText('ejemplo.com/receta');
    await expect(field).toHaveValue('');
    await expect(page.getByRole('button', { name: /^Quitar el filtro De:/ })).toHaveCount(0);
  });

  await test.step('a click on the chip puts it back in the field to fix it', async () => {
    await page.getByRole('button', { name: 'Corregir el filtro Tiene: enlace' }).click();
    await expect(field).toHaveValue('tiene:enlace');
    await expect(page.getByRole('button', { name: /^Quitar el filtro/ })).toHaveCount(0);
    await field.fill('');
  });

  await test.step('de: and a letter suggest people, and Enter completes it', async () => {
    await field.pressSequentially('de:l');
    await expect(highlighted).toHaveText(/Luis/);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Quitar el filtro De: Luis' })).toBeVisible();
    // Backspace with the field empty removes the last chip.
    await page.keyboard.press('Backspace');
    await expect(page.getByRole('button', { name: 'Quitar el filtro De: Luis' })).toBeHidden();
  });

  await test.step('the arrows pick a filter and Enter applies it', async () => {
    await page.keyboard.press('ArrowDown');
    await expect(highlighted).toHaveText(/De un usuario específico/);
    await page.keyboard.press('ArrowDown');
    await expect(highlighted).toHaveText(/Incluye un tipo concreto de datos/);
    await page.keyboard.press('Enter');
    await expect(field).toHaveValue('tiene:');
  });

  await test.step('Escape closes the dropdown without clearing', async () => {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
    await expect(field).toHaveValue('tiene:');
  });

  await test.step('a word that starts a filter is completed with Tab', async () => {
    await field.fill('');
    await field.pressSequentially('tie');
    await expect(highlighted).toHaveText(/Incluye un tipo concreto de datos/);
    await page.keyboard.press('Tab');
    await expect(field).toHaveValue('tiene:');
    await expect(field).toBeFocused();
  });
});

test('pin and unpin in a DM, with its notice and its list', async ({ page, playwright }) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);
  await send(cl, luis, dm.channelId, 'La dirección es calle del Pez 12');

  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);

  await test.step('empty, the list invites to pin', async () => {
    await page.getByRole('button', { name: 'Mensajes fijados' }).click();
    await expect(
      page.getByText('Este mensaje directo no tiene ningún mensaje fijado… aún.'),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('right click pins, with confirmation', async () => {
    const row = page.locator('article', { hasText: 'La dirección es calle del Pez 12' });
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Fijar mensaje' }).click();
    const dialog = page.getByRole('dialog', { name: 'Fijar el mensaje' });
    await expect(dialog).toContainText('La dirección es calle del Pez 12');
    await dialog.getByRole('button', { name: 'Fijar', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(/Has fijado un mensaje en esta conversación/)).toBeVisible();
    await expect(row.getByLabel('Fijado')).toBeVisible();
  });

  await test.step('"See all" opens the list, and it is unpinned from there', async () => {
    await page.getByRole('button', { name: 'Ver todos' }).click();
    const list = page.getByRole('list', { name: 'Mensajes fijados' });
    await expect(list).toContainText('La dirección es calle del Pez 12');
    await list.getByRole('listitem').hover();
    await list.getByRole('button', { name: 'Desfijar' }).click();
    const dialog = page.getByRole('dialog', { name: 'Desfijar el mensaje' });
    await dialog.getByRole('button', { name: 'Desfijar', exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'Mensajes fijados' }).click();
    await expect(
      page.getByText('Este mensaje directo no tiene ningún mensaje fijado… aún.'),
    ).toBeVisible();
  });
});

test('in a server, pinning goes by permission', async ({ browser, playwright }) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const luis = await createUser(cl, 'Luis');
  const headers = { ...ORIGIN, cookie: ana.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Club' } })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general}/invites`, { headers, data: {} })
  ).json()) as { code: string };
  await cl.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });
  await send(ca, ana, general, 'Normas: sed amables');

  const luisPage = await (await browser.newContext()).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);
  const row = luisPage.locator('article', { hasText: 'Normas: sed amables' });
  await expect(row).toBeVisible();

  await test.step("without PIN_MESSAGES, the menu doesn't offer pinning", async () => {
    await row.click({ button: 'right' });
    await expect(luisPage.getByRole('menuitem', { name: 'Copiar texto' })).toBeVisible();
    await expect(luisPage.getByRole('menuitem', { name: 'Fijar mensaje' })).toHaveCount(0);
    await luisPage.keyboard.press('Escape');
  });

  await test.step('with a role that grants it, it does, without reloading', async () => {
    const role = (await (
      await ca.post(`${API}/api/v1/guilds/${server.id}/roles`, {
        headers,
        data: { name: 'Fijadores', permissions: String(1n << 14n) },
      })
    ).json()) as { id: string };
    await ca.put(`${API}/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role.id}`, {
      headers,
    });
    await expect(async () => {
      await row.click({ button: 'right' });
      await expect(luisPage.getByRole('menuitem', { name: 'Fijar mensaje' })).toBeVisible({
        timeout: 1_000,
      });
    }).toPass();
    await luisPage.getByRole('menuitem', { name: 'Fijar mensaje' }).click();
    await luisPage
      .getByRole('dialog', { name: 'Fijar el mensaje' })
      .getByRole('button', { name: 'Fijar', exact: true })
      .click();
    await expect(luisPage.getByText(/Has fijado un mensaje en este canal/)).toBeVisible();
  });

  await test.step('and the search filters the pinned ones', async () => {
    await searchField(luisPage).fill('fijado:sí');
    await luisPage.keyboard.press('Escape');
    await luisPage.keyboard.press('Enter');
    const results = luisPage.getByRole('complementary', { name: 'Resultados de la búsqueda' });
    await expect(results.getByRole('status')).toHaveText('1 resultado');
    await expect(results).toContainText('Normas: sed amables');
  });
});

test("the DM's profile in the right column, with what you have in common", async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cm = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Marta');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await makeFriends({ context: ca, user: ana }, { context: cm, user: marta });
  await makeFriends({ context: cl, user: luis }, { context: cm, user: marta });
  await cl.patch(`${API}/api/v1/users/@me`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { bio: 'Toco el bajo los jueves' },
  });
  const dm = await openDm(ca, ana, [luis.id]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);

  const profile = page.getByRole('complementary', { name: 'Perfil de Luis' });
  await expect(profile).toBeVisible();
  await expect(profile).toContainText('Toco el bajo los jueves');
  await expect(profile).toContainText('Miembro desde');
  await expect(profile.getByRole('button', { name: /Amigos en común — 1/ })).toBeVisible();
  await profile.getByRole('button', { name: /Amigos en común/ }).click();
  await expect(profile.getByRole('button', { name: 'Marta' })).toBeVisible();

  await profile.getByRole('button', { name: 'Ver perfil completo' }).click();
  await expect(page.getByRole('dialog')).toContainText('Luis');
  await page.keyboard.press('Escape');

  // The header button hides it and brings it back.
  await page.getByRole('button', { name: 'Ocultar su perfil' }).click();
  await expect(profile).toBeHidden();
  await page.getByRole('button', { name: 'Mostrar su perfil' }).click();
  await expect(profile).toBeVisible();
});

test('a bot’s v2 message is found by the text of its components, highlighted, and the result jumps to it', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Partes');
  const bot = seedBot(server.id, ana.id, 'Meteo');
  // As a bot leaves it (0.0.28; docs/02, the v2 messages' search): no text of its own,
  // the text in text displays, a button beside one.
  const report = seedComponentsMessage({
    guildId: server.id,
    channelId: server.channel,
    botId: bot.id,
    flags: MessageFlag.IS_COMPONENTS_V2,
    components: [
      {
        type: ComponentType.CONTAINER,
        id: 1,
        components: [
          { type: ComponentType.TEXT_DISPLAY, id: 2, content: '## Parte del día' },
          {
            type: ComponentType.SECTION,
            id: 3,
            components: [
              { type: ComponentType.TEXT_DISPLAY, id: 4, content: 'Mañana, borrasca en el norte' },
            ],
            accessory: {
              type: ComponentType.BUTTON,
              id: 5,
              style: 1,
              label: 'Granizo',
              customId: 'more',
            },
          },
        ],
      },
    ],
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.channel}`);
  await expect(page.locator(`article[data-message-id="${report}"]`)).toBeVisible();
  const results = page.getByRole('complementary', { name: 'Resultados de la búsqueda' });

  await test.step('by a word of its text, without accents: one result, highlighted', async () => {
    await searchField(page).fill('manana borras');
    await page.keyboard.press('Enter');
    await expect(results.getByRole('status')).toHaveText('1 resultado');
    await expect(results.locator('mark', { hasText: 'Mañana' })).toBeVisible();
    await expect(results.locator('mark', { hasText: 'borrasca' })).toBeVisible();
    await expect(results).toContainText('Parte del día');
  });

  await test.step('a button’s label isn’t its text', async () => {
    await searchField(page).fill('granizo');
    await page.keyboard.press('Enter');
    await expect(results.getByRole('status')).toHaveText('Ningún resultado');
  });

  await test.step('the result jumps to the message', async () => {
    await searchField(page).fill('norte');
    await page.keyboard.press('Enter');
    await results.getByRole('button', { name: 'Ir al mensaje de Meteo' }).click();
    await expect(page.locator(`article[data-message-id="${report}"]`)).toHaveClass(/flash/);
  });
});
