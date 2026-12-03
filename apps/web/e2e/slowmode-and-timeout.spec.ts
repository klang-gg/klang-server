import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';
import { continuousNoise } from './utils/voice.js';

/**
 * Slowmode (docs/02) and timeout (docs/04, timeouts), end to end: the server enforces it,
 * and the interface tells each person right away.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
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
  return user;
}

async function call(
  ctx: APIRequestContext,
  user: TestUser,
  method: string,
  path: string,
  data?: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  const text = await response.text();
  return {
    status: response.status(),
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

/** A server of Ana's with Luis inside and a voice channel. */
async function setUp(name: string) {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cb, 'Luis');
  for (const [ctx, person] of [
    [ca, ana],
    [cb, luis],
  ] as const) {
    // Without noise suppression: the fake microphone is noise and RNNoise would erase it.
    await call(ctx, person, 'PATCH', '/api/v1/users/@me/settings', { noiseSuppression: false });
  }
  const server = (await call(ca, ana, 'POST', '/api/v1/guilds', { name })).body as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const chatId = String(
    (
      await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
        type: 'voice',
        name: 'Charla',
      })
    ).body['id'],
  );
  const code = String(
    (await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {})).body['code'],
  );
  expect((await call(cb, luis, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
  return { ca, cb, ana, luis, server, general, chatId };
}

async function tab(browser: Browser, user: TestUser, path: string): Promise<Page> {
  const page = await (
    await browser.newContext({ locale: 'es-ES', permissions: ['microphone'] })
  ).newPage();
  await signIn(page, user);
  await page.goto(path);
  return page;
}

const field = (page: Page) => page.getByRole('textbox', { name: 'Escribe un mensaje' });

test('slowmode: set on the channel, the second message waits and the countdown shows', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana, luis, server, general } = await setUp('Lento');
  const path = `/servers/${server.id}/${general}`;
  const anaPage = await tab(browser, ana, path);
  const luisPage = await tab(browser, luis, path);

  await test.step("Ana sets it in the channel's settings", async () => {
    await anaPage.getByRole('button', { name: 'Editar #general' }).click();
    const dialog = anaPage.getByRole('dialog');
    await dialog.getByLabel('Modo lento').selectOption({ label: '10 segundos' });
    await dialog.getByRole('button', { name: 'Guardar cambios' }).click();
    await expect(dialog.getByText('Guardado')).toBeVisible();
    await anaPage.keyboard.press('Escape');
  });

  await test.step('Luis is told right away', async () => {
    await expect(luisPage.getByText('Modo lento activado')).toBeVisible({ timeout: 10_000 });
    // Ana manages the channel: she doesn't wait, and it isn't shown to her.
    await expect(anaPage.getByText('Modo lento activado')).toHaveCount(0);
  });

  await test.step('the first one goes out; the second waits, with the countdown', async () => {
    await field(luisPage).fill('uno');
    await field(luisPage).press('Enter');
    await expect(luisPage.locator('article', { hasText: 'uno' })).toBeVisible();
    const indicator = luisPage.locator('[data-slowmode]');
    await expect(indicator).toHaveText(/0:(0\d|10)/);

    await field(luisPage).fill('dos');
    await field(luisPage).press('Enter');
    // It isn't sent: what's typed stays in the field and doesn't show in the conversation.
    await expect(field(luisPage)).toHaveValue('dos');
    await expect(luisPage.locator('article', { hasText: 'dos' })).toHaveCount(0);
  });

  await test.step('if the server refuses it, the optimistic one is removed with a clear notice', async () => {
    // On reloading the client's wait is lost; the server keeps counting it.
    await luisPage.reload();
    await field(luisPage).fill('tres');
    await field(luisPage).press('Enter');
    await expect(luisPage.getByText(/Este canal tiene modo lento/)).toBeVisible();
    await expect(luisPage.locator('article', { hasText: 'tres' })).toHaveCount(0);
    await expect(field(luisPage)).toHaveValue('tres');
    await expect(luisPage.locator('[data-slowmode]')).toHaveText(/0:0\d/);
  });

  await test.step('when the wait ends he can again', async () => {
    await expect(luisPage.getByText('Modo lento activado')).toBeVisible({ timeout: 15_000 });
    await field(luisPage).press('Enter');
    await expect(luisPage.locator('article', { hasText: 'tres' })).toBeVisible();
  });

  await test.step('Ana writes in a row', async () => {
    // Texts that don't show in the name or the time: "a2" matched "Ana23:28" at night.
    for (const text of ['uno seguido', 'dos seguidos']) {
      await field(anaPage).fill(text);
      await field(anaPage).press('Enter');
      await expect(anaPage.locator('article', { hasText: text })).toBeVisible();
    }
  });
});

test("timeout: the timed-out one can't write or speak and sees it right away; removing it lets him again", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, server, general, chatId } = await setUp('Aislar');
  const path = `/servers/${server.id}/${general}`;
  const anaPage = await tab(browser, ana, path);
  const luisPage = await tab(browser, luis, path);
  const chat = (page: Page) => page.getByRole('button', { name: /^Charla, canal de voz/ });
  const members = (page: Page) =>
    page.getByRole('complementary', { name: 'Miembros del servidor' });

  await test.step('Luis is in voice', async () => {
    await chat(luisPage).click();
    await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  });

  await test.step('Ana times him out for 5 minutes from the right click', async () => {
    await members(anaPage).getByRole('button', { name: /Luis/ }).click({ button: 'right' });
    await anaPage.getByRole('menuitem', { name: 'Aislar' }).click();
    await anaPage.getByRole('menuitem', { name: '5 minutos' }).click();
    await expect(anaPage.getByText('Has aislado a Luis durante 5 minutos.')).toBeVisible();
    // The icon, in both of their lists.
    for (const page of [anaPage, luisPage]) {
      await expect(members(page).locator('[data-timed-out-badge]')).toHaveCount(1, {
        timeout: 10_000,
      });
    }
  });

  await test.step('Luis sees it right away: no composer, out of voice and with how much is left', async () => {
    await expect(luisPage.getByText(/Te han puesto en aislamiento en Aislar/)).toBeVisible();
    await expect(luisPage.locator('[data-timed-out]')).toContainText(/Te quedan (4:5\d|5:00)/);
    await expect(field(luisPage)).toHaveCount(0);
    await expect(luisPage.getByText('Te han desconectado de la voz.')).toBeVisible({
      timeout: 10_000,
    });
    await expect(luisPage.getByText('Voz conectada')).toHaveCount(0);
    // He can't join again: the channel doesn't let him (and nor does the server, below).
    await expect(chat(luisPage)).toBeDisabled();
  });

  await test.step('the server also stops him even if he tries by hand', async () => {
    const ctx = await apiRequest.newContext();
    const write = await call(ctx, luis, 'POST', `/api/v1/channels/${general}/messages`, {
      content: 'a escondidas',
    });
    expect(write.status).toBe(403);
    expect(write.body['code']).toBe(4010);
    const voice = await call(ctx, luis, 'POST', `/api/v1/channels/${chatId}/voice`, {
      e2ee: true,
    });
    expect(voice.status).toBe(403);
    expect(voice.body['code']).toBe(4010);
  });

  await test.step('on removing it he can write and speak again', async () => {
    await members(anaPage).getByRole('button', { name: /Luis/ }).click({ button: 'right' });
    await anaPage.getByRole('menuitem', { name: 'Quitar el aislamiento' }).click();
    await expect(anaPage.getByText('Has quitado el aislamiento a Luis.')).toBeVisible();
    await expect(luisPage.getByText(/Te han quitado el aislamiento en Aislar/)).toBeVisible();
    await expect(members(luisPage).locator('[data-timed-out-badge]')).toHaveCount(0);

    await field(luisPage).fill('ya puedo');
    await field(luisPage).press('Enter');
    await expect(anaPage.locator('article', { hasText: 'ya puedo' })).toBeVisible();

    await chat(luisPage).click();
    await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  });
});

test('timeout: it expires on its own and the composer comes back without reloading', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const { ca, ana, luis, server, general } = await setUp('Caduca');
  const luisPage = await tab(browser, luis, `/servers/${server.id}/${general}`);
  await expect(field(luisPage)).toBeVisible();

  const set = await call(ca, ana, 'PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/timeout`, {
    seconds: 3,
  });
  expect(set.status).toBe(200);
  await expect(luisPage.locator('[data-timed-out]')).toBeVisible({ timeout: 5_000 });
  // Nobody removes it: the gateway rebuilds his view on time.
  await expect(field(luisPage)).toBeVisible({ timeout: 10_000 });
  await expect(luisPage.locator('[data-timed-out]')).toHaveCount(0);
});
