import { sql } from './utils/staff.js';
import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  createUser,
  openProfileDialog,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Public threads (Klang 0.0.24, docs/02 and docs/08, threads), through the interface: opening
 * one from a message and replying in it, seeing it live in another tab (the “N replies” and the
 * followed thread under its channel, unread), a standalone thread with its notice, locking and
 * renaming by a moderator, a thread that goes quiet for 7 days leaving the active list and
 * coming back when someone writes, and a channel that doesn't let you open them.
 */

const CREATE_THREADS = 1n << 15n;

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

interface Setup {
  readonly ana: TestUser;
  readonly luis: TestUser;
  readonly server: string;
  readonly general: string;
  readonly everyone: string;
  readonly asAna: APIRequestContext;
}

async function setUp(playwright: { request: { newContext: () => Promise<APIRequestContext> } }) {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const luis = await createUser(cl, 'Luis');
  const headers = { ...ORIGIN, cookie: ana.cookie };
  const created = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Club' } })
  ).json()) as {
    id: string;
    channels: { id: string; type: string }[];
    roles: { id: string; isEveryone: boolean }[];
  };
  const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
  const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general}/invites`, { headers, data: {} })
  ).json()) as { code: string };
  await cl.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });
  return { ana, luis, server: created.id, general, everyone, asAna: ca } satisfies Setup;
}

async function post(ctx: APIRequestContext, user: TestUser, channel: string, content: string) {
  const response = await ctx.post(`${API}/api/v1/channels/${channel}/messages`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { content },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as { id: string };
}

function message(page: Page, text: string) {
  return page.locator('article').filter({ hasText: text });
}

test('a thread from a message: reply in it, and another tab sees it live', async ({
  page,
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, server, general, asAna } = await setUp(playwright);
  await post(asAna, ana, general, '¿Quién se apunta al torneo del sábado?');

  const luisPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server}/${general}`);
  await expect(message(luisPage, 'torneo del sábado')).toBeVisible();

  await signIn(page, ana);
  await page.goto(`/servers/${server}/${general}`);

  await test.step('Ana opens it from the message’s right-click menu', async () => {
    await message(page, 'torneo del sábado').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Crear hilo' }).click();
    const dialog = page.getByRole('dialog', { name: 'Crear hilo' });
    // It starts with the message's first words.
    await expect(dialog.getByLabel('Nombre del hilo')).toHaveValue(/¿Quién se apunta/);
    await dialog.getByLabel('Nombre del hilo').fill('Torneo del sábado');
    await dialog.getByRole('button', { name: 'Crear hilo' }).click();
    await expect(dialog).toBeHidden();
    const panel = page.getByRole('complementary', { name: 'Hilo Torneo del sábado' });
    await expect(panel).toBeVisible();
    // The message it was born from, on top.
    await expect(panel.locator('[data-thread-starter]')).toContainText('torneo del sábado');
    await expect(panel.getByRole('button', { name: 'Dejar de seguir' })).toBeVisible();
  });

  await test.step('Luis sees the thread under the message, live', async () => {
    const chip = message(luisPage, 'torneo del sábado').getByRole('button', {
      name: /Torneo del sábado/,
    });
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await expect(chip).toContainText('Abrir hilo');
  });

  await test.step('Ana replies in the thread; the count moves on Luis’s tab', async () => {
    const panel = page.getByRole('complementary', { name: 'Hilo Torneo del sábado' });
    const composer = panel.getByRole('textbox');
    await composer.fill('Yo me apunto');
    await composer.press('Enter');
    await expect(panel.locator('article').filter({ hasText: 'Yo me apunto' })).toBeVisible();
    // The channel doesn't get it: it's the thread's.
    await expect(
      page.getByRole('log').first().locator('article').filter({ hasText: 'Yo me apunto' }),
    ).toHaveCount(0);
    const chip = message(luisPage, 'torneo del sábado').getByRole('button', {
      name: /Torneo del sábado/,
    });
    await expect(chip).toContainText('1 respuesta', { timeout: 10_000 });
  });

  await test.step('Luis follows it; a new reply shows it unread under its channel', async () => {
    await message(luisPage, 'torneo del sábado')
      .getByRole('button', { name: /Torneo del sábado/ })
      .click();
    const panel = luisPage.getByRole('complementary', { name: 'Hilo Torneo del sábado' });
    await expect(panel.locator('article').filter({ hasText: 'Yo me apunto' })).toBeVisible();
    // From someone's name in the thread, their card and then their full profile, as in a channel.
    await panel
      .locator('article')
      .filter({ hasText: 'Yo me apunto' })
      .getByText('Ana', { exact: true })
      .first()
      .click();
    await openProfileDialog(luisPage, 'Ana');
    const profile = luisPage.getByRole('dialog', { name: 'Ana', exact: true });
    await expect(profile).toBeVisible();
    await luisPage.keyboard.press('Escape');
    await expect(profile).toBeHidden();
    await panel.getByRole('button', { name: 'Seguir' }).click();
    await expect(panel.getByRole('button', { name: 'Dejar de seguir' })).toBeVisible();
    await panel.getByRole('button', { name: 'Cerrar hilo' }).click();
    await expect(panel).toBeHidden();

    const row = luisPage.getByRole('link', { name: 'Hilo Torneo del sábado' });
    await expect(row).toBeVisible();
    await post(
      asAna,
      ana,
      (await threadIdOf(asAna, ana, general, 'Torneo del sábado')) ?? '',
      'Somos tres',
    );
    await expect(row.getByText('Sin leer')).toBeAttached({ timeout: 10_000 });
    await expect(
      message(luisPage, 'torneo del sábado').getByRole('button', { name: /Torneo del sábado/ }),
    ).toContainText('2 respuestas');
    // Opening it from the list reads it.
    await row.click();
    await expect(
      luisPage
        .getByRole('complementary', { name: 'Hilo Torneo del sábado' })
        .locator('article')
        .filter({ hasText: 'Somos tres' }),
    ).toBeVisible();
    await expect(row.getByText('Sin leer')).toHaveCount(0, { timeout: 10_000 });
  });

  await test.step('in another channel, the thread is no longer the selected row', async () => {
    const row = luisPage.getByRole('link', { name: 'Hilo Torneo del sábado' });
    await expect(row).toHaveAttribute('aria-current', 'page');
    const other = (await (
      await asAna.post(`${API}/api/v1/guilds/${server}/channels`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: { name: 'charla', type: 'text' },
      })
    ).json()) as { id: string };
    // From the list, without reloading: the open thread stays in memory, and its panel only
    // shows next to its channel, so its row mustn't say you're there.
    await luisPage.locator(`a[href$="/${other.id}"]`).click();
    await expect(luisPage).toHaveURL(new RegExp(`/${other.id}$`));
    await expect(row).not.toHaveAttribute('aria-current', 'page');
  });
});

/** A channel's thread id by its name, from the API (the active list). */
async function threadIdOf(
  ctx: APIRequestContext,
  user: TestUser,
  channel: string,
  name: string,
): Promise<string | undefined> {
  const list = (await (
    await ctx.get(`${API}/api/v1/channels/${channel}/threads?active=true`, {
      headers: { ...ORIGIN, cookie: user.cookie },
    })
  ).json()) as { threads: { id: string; name: string }[] };
  return list.threads.find((thread) => thread.name === name)?.id;
}

test('a standalone thread leaves its notice; a moderator locks and renames it', async ({
  page,
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, server, general } = await setUp(playwright);

  await signIn(page, luis);
  await page.goto(`/servers/${server}/${general}`);

  await test.step('Luis opens a standalone thread from the channel’s threads button', async () => {
    await page.getByRole('button', { name: 'Hilos', exact: true }).click();
    await expect(page.getByText('Aquí no hay hilos activos.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Nuevo hilo' }).click();
    const dialog = page.getByRole('dialog', { name: 'Nuevo hilo' });
    await dialog.getByLabel('Nombre del hilo').fill('Fuera de tema');
    await dialog.getByLabel('Primer mensaje').fill('Aquí hablamos de lo demás');
    await dialog.getByRole('button', { name: 'Crear hilo' }).click();
    const panel = page.getByRole('complementary', { name: 'Hilo Fuera de tema' });
    await expect(panel.locator('article').filter({ hasText: 'Aquí hablamos' })).toBeVisible();
    await expect(panel.getByText('Aquí empieza el hilo.')).toBeVisible();
    // The notice in the channel opens it.
    await expect(page.getByText('Has abierto un hilo:')).toBeVisible();
  });

  const anaPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(anaPage, ana);
  await anaPage.goto(`/servers/${server}/${general}`);

  await test.step('Ana (who moderates) sees the notice and opens the thread from it', async () => {
    await expect(anaPage.getByText('Luis ha abierto un hilo:')).toBeVisible();
    await anaPage.getByRole('button', { name: 'Fuera de tema' }).click();
    await expect(anaPage.getByRole('complementary', { name: 'Hilo Fuera de tema' })).toBeVisible();
  });

  await test.step('Ana locks it: Luis can’t write any more, and Ana can', async () => {
    const panel = anaPage.getByRole('complementary', { name: 'Hilo Fuera de tema' });
    await panel.getByRole('button', { name: 'Opciones del hilo' }).click();
    await anaPage.getByRole('menuitem', { name: 'Bloquear hilo' }).click();
    await expect(panel.getByRole('heading').getByLabel('Bloqueado')).toBeVisible();
    const lukePanel = page.getByRole('complementary', { name: 'Hilo Fuera de tema' });
    await expect(lukePanel.getByRole('heading').getByLabel('Bloqueado')).toBeVisible({
      timeout: 10_000,
    });
    await expect(lukePanel.getByRole('textbox')).toHaveCount(0);
    const composer = panel.getByRole('textbox');
    await composer.fill('Cerrado por ahora');
    await composer.press('Enter');
    await expect(panel.locator('article').filter({ hasText: 'Cerrado por ahora' })).toBeVisible();
  });

  await test.step('Ana renames it, and Luis sees the new name', async () => {
    const panel = anaPage.getByRole('complementary', { name: 'Hilo Fuera de tema' });
    await panel.getByRole('button', { name: 'Opciones del hilo' }).click();
    await anaPage.getByRole('menuitem', { name: 'Renombrar hilo' }).click();
    const dialog = anaPage.getByRole('dialog', { name: 'Renombrar hilo' });
    await dialog.getByLabel('Nombre del hilo').fill('Charla');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(anaPage.getByRole('complementary', { name: 'Hilo Charla' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Hilo Charla' })).toBeVisible({
      timeout: 10_000,
    });
  });
});

test('a thread 7 days quiet leaves the active list and comes back when someone writes', async ({
  page,
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general, asAna } = await setUp(playwright);
  const thread = (await (
    await asAna.post(`${API}/api/v1/channels/${general}/threads`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Olvidado' },
    })
  ).json()) as { id: string };
  // Eight days ago: its last activity, by hand in the database.
  const eightDays = (
    BigInt(Date.now() - 8 * 24 * 60 * 60 * 1000 - 1735689600000) << 22n
  ).toString();
  sql(`update channels set last_message_id = ${eightDays} where id = ${thread.id};`);

  await signIn(page, ana);
  await page.goto(`/servers/${server}/${general}`);
  // Not under its channel any more, though Ana follows it.
  await expect(page.getByRole('link', { name: 'Hilo Olvidado' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Hilos', exact: true }).click();
  await expect(page.getByText('Aquí no hay hilos activos.', { exact: false })).toBeVisible();
  await page.getByRole('tablist').getByRole('tab', { name: 'Inactivos' }).click();
  await expect(page.getByRole('button', { name: /Olvidado/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tablist').getByRole('tab', { name: 'Inactivos' })).toBeHidden();

  // Another tab of Ana's, that hasn't opened the list: nothing under the channel either.
  const other = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(other, ana);
  await other.goto(`/servers/${server}/${general}`);
  // The channel list comes with the READY: from here on the gateway's events reach it.
  await expect(other.getByText('Has abierto un hilo:')).toBeVisible();
  await expect(other.getByRole('link', { name: /general/ }).first()).toBeVisible();
  await expect(other.getByRole('link', { name: 'Hilo Olvidado' })).toHaveCount(0);

  // Luis writes: it's active again and, without reloading nor opening the list, it's back under
  // its channel, unread (docs/03, THREAD_MEMBER_UPDATE with revived).
  await post(asAna, luis, thread.id, 'He vuelto');
  const row = other.getByRole('link', { name: 'Hilo Olvidado' });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(row.getByText('Sin leer')).toBeAttached();

  await page.getByRole('button', { name: 'Hilos', exact: true }).click();
  await page.getByRole('tablist').getByRole('tab', { name: 'Activos', exact: true }).click();
  await expect(page.getByRole('tabpanel').getByRole('button', { name: /Olvidado/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('link', { name: 'Hilo Olvidado' })).toBeVisible();
});

test('a channel that denies opening threads doesn’t offer it', async ({ page, playwright }) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general, everyone, asAna } = await setUp(playwright);
  const response = await asAna.put(`${API}/api/v1/channels/${general}/permissions/${everyone}`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { targetType: 'role', allow: '0', deny: CREATE_THREADS.toString() },
  });
  expect(response.status()).toBe(204);
  await post(asAna, ana, general, 'Sin hilos aquí');

  await signIn(page, luis);
  await page.goto(`/servers/${server}/${general}`);
  await message(page, 'Sin hilos aquí').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Responder' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Crear hilo' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Nor "New thread" in the list.
  await page.getByRole('button', { name: 'Hilos', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Nuevo hilo' })).toHaveCount(0);
});

test('a thread you don’t follow, from before you came in, opens from its chip and stays read', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general } = await setUp(playwright);
  const asLuis = await playwright.request.newContext();
  // Luis opens it and writes in it before Ana arrives: Ana doesn't follow it.
  const from = await post(asLuis, luis, general, 'Otro tema para hablar');
  const created = await asLuis.post(
    `${API}/api/v1/channels/${general}/messages/${from.id}/threads`,
    { headers: { ...ORIGIN, cookie: luis.cookie }, data: { name: 'Pelis del finde' } },
  );
  expect(created.ok()).toBe(true);
  const thread = (await created.json()) as { id: string };
  const last = await post(asLuis, luis, thread.id, 'Una peli buenísima');

  // The channel's first page arrives alongside the connection: its thread must survive the READY.
  await signIn(page, ana);
  await page.goto(`/servers/${server}/${general}`);
  await message(page, 'otro tema para hablar')
    .getByRole('button', { name: /Pelis del finde/ })
    .click();
  const panel = page.getByRole('complementary', { name: 'Hilo Pelis del finde' });
  await expect(panel.locator('article').filter({ hasText: 'Una peli buenísima' })).toBeVisible();
  // Read on the server, not only on screen: it stays read after reloading.
  await expect
    .poll(() =>
      sql(
        `select last_read_message_id from read_states where channel_id = ${thread.id} and user_id = (select id from users where username = '${ana.username}')`,
      ).trim(),
    )
    .toBe(last.id);
});

test('“Mark as read” on the server also reads the threads you follow', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general, asAna } = await setUp(playwright);
  const asLuis = await playwright.request.newContext();
  const from = await post(asLuis, luis, general, 'Quedamos el viernes');
  const created = await asLuis.post(
    `${API}/api/v1/channels/${general}/messages/${from.id}/threads`,
    { headers: { ...ORIGIN, cookie: luis.cookie }, data: { name: 'Plan del viernes' } },
  );
  const thread = (await created.json()) as { id: string };
  // Ana writes in it, so she follows it; then she reads general and leaves.
  await post(asAna, ana, thread.id, 'Yo voy');

  await signIn(page, ana);
  await page.goto(`/servers/${server}/${general}`);
  await page.goto('/messages');
  const last = await post(asLuis, luis, thread.id, '¿A qué hora?');

  // The server shows unread because of the thread; marking it read turns it off for good.
  const serverIcon = page
    .getByRole('navigation', { name: 'Servidores' })
    .locator(`a[href*="${server}"]`);
  await serverIcon.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Marcar como leído' }).click();
  await expect
    .poll(() =>
      sql(
        `select last_read_message_id from read_states where channel_id = ${thread.id} and user_id = (select id from users where username = '${ana.username}')`,
      ).trim(),
    )
    .toBe(last.id);
  await page.goto(`/servers/${server}/${general}`);
  const row = page.getByRole('link', { name: 'Hilo Plan del viernes' });
  await expect(row).toBeVisible();
  await expect(row.getByText('Sin leer')).toHaveCount(0);
});

test('a standalone thread from the composer’s +, and none inside a thread', async ({
  page,
  playwright,
}) => {
  const { ana, server, general } = await setUp(playwright);
  await signIn(page, ana);
  await page.goto(`/servers/${server}/${general}`);

  // The + offers a file, a poll and a thread.
  await page
    .getByRole('button', { name: 'Adjuntar un fichero, crear una encuesta o un hilo' })
    .click();
  await page.getByRole('menuitem', { name: 'Crear hilo' }).click();
  const dialog = page.getByRole('dialog', { name: 'Nuevo hilo' });
  await dialog.getByLabel('Nombre del hilo').fill('Desde el más');
  await dialog.getByLabel('Primer mensaje').fill('Abierto desde el composer');
  await dialog.getByRole('button', { name: 'Crear hilo' }).click();
  const panel = page.getByRole('complementary', { name: 'Hilo Desde el más' });
  await expect(
    panel.locator('article').filter({ hasText: 'Abierto desde el composer' }),
  ).toBeVisible();

  // Inside the thread, its own + doesn't offer another thread.
  await panel.getByRole('button', { name: /^Adjuntar un fichero/ }).click();
  await expect(page.getByRole('menuitem', { name: 'Crear una encuesta' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Crear hilo' })).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('a followed standalone thread nobody has written in is read on opening it', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general, asAna } = await setUp(playwright);
  // Ana opens it without a first message: the thread has nothing but its own id.
  const created = await asAna.post(`${API}/api/v1/channels/${general}/threads`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Vacío' },
  });
  expect(created.ok()).toBe(true);
  const thread = (await created.json()) as { id: string };

  await signIn(page, luis);
  await page.goto(`/servers/${server}/${general}`);
  await page.getByRole('button', { name: 'Vacío' }).click();
  const panel = page.getByRole('complementary', { name: 'Hilo Vacío' });
  await panel.getByRole('button', { name: 'Seguir' }).click();
  await expect(panel.getByRole('button', { name: 'Dejar de seguir' })).toBeVisible();

  // Open, it's read up to the thread's own id; it used to stay unread under its channel.
  const row = page.getByRole('link', { name: 'Hilo Vacío' });
  await expect(row).toBeVisible();
  await expect(row.getByText('Sin leer')).toHaveCount(0);
  await expect
    .poll(() =>
      sql(
        `select last_read_message_id from read_states where channel_id = ${thread.id} and user_id = (select id from users where username = '${luis.username}')`,
      ).trim(),
    )
    .toBe(thread.id);
  await panel.getByRole('button', { name: 'Cerrar hilo' }).click();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Hilo Vacío' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Hilo Vacío' }).getByText('Sin leer')).toHaveCount(0);
});
