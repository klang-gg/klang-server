import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import {
  API,
  GATEWAY,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
  openProfileDialog,
} from './utils/users.js';

/**
 * What each person is playing (docs/00, game activity), seen by someone else: under their
 * name in friends, in direct messages and in the member list, and in their profile with how
 * long they've been at it. And with "Show what you’re playing" off, nobody sees it: the server
 * decides, so not even if the client keeps sending it.
 *
 * Nothing is detected in the browser: Ana's game is sent by a hand-made connection to the
 * gateway, as her desktop app would send it (op 3 with `activity`).
 */

/** Creating servers requires a registered account (docs/00). */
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

/** What someone's desktop app would do: connect and say what they're playing. */
async function desktopOf(ctx: APIRequestContext, user: TestUser) {
  const { token } = (await (
    await ctx.post(`${API}/api/v1/gateway/ticket`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: {},
    })
  ).json()) as { token: string };

  const socket = new WebSocket(GATEWAY);
  const ready = new Promise<void>((resolve, reject) => {
    socket.addEventListener('error', () => {
      reject(new Error('Could not connect to the gateway.'));
    });
    socket.addEventListener('message', (event) => {
      const frame = JSON.parse(String((event as { data: unknown }).data)) as {
        op: number;
        t?: string;
      };
      if (frame.op === 10) socket.send(JSON.stringify({ op: 2, d: { token } }));
      if (frame.t === 'READY') resolve();
    });
  });
  await ready;

  return {
    play(name: string, since: number): void {
      socket.send(
        JSON.stringify({
          op: 3,
          d: { activity: { name, gameId: null, startedAt: since } },
        }),
      );
    },
    close(): void {
      socket.close();
    },
  };
}

test("someone else sees what you're playing; with privacy turned off, they don't", async ({
  browser,
}) => {
  test.setTimeout(90_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });
  await openDm(ca, ana, [luis.id]);

  // A server of Ana's with Luis inside, for the member list.
  const asAna = async (path: string, data: object = {}) =>
    (await (
      await ca.post(`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data })
    ).json()) as { id: string; code: string; channels: { id: string }[] };
  const server = await asAna('/api/v1/guilds', { name: 'La partida' });
  const general = server.channels[0]?.id ?? '';
  const { code } = await asAna(`/api/v1/channels/${general}/invites`);
  await cb.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });

  const desktop = await desktopOf(ca, ana);
  desktop.play('Dead by Daylight', Date.now() - 25 * 60_000);

  const luisContext = await browser.newContext();
  const luisPage = await luisContext.newPage();
  await signIn(luisPage, luis);

  await test.step('in the friends list, the game instead of the status', async () => {
    await luisPage.goto('/messages');
    const friend = luisPage
      .getByRole('listitem')
      .filter({ has: luisPage.getByRole('button', { name: 'Escribir a Ana' }) });
    await expect(friend.getByText('Jugando a Dead by Daylight')).toBeVisible({ timeout: 10_000 });
  });

  await test.step('in the direct messages, under her name', async () => {
    const conversations = luisPage.getByRole('navigation', { name: 'Conversaciones' });
    await expect(
      conversations.getByRole('link', { name: /Ana/ }).getByText('Jugando a Dead by Daylight'),
    ).toBeVisible();
  });

  await test.step("in the server's member list, and in her profile with the time", async () => {
    await luisPage.goto(`/servers/${server.id}/${general}`);
    const members = luisPage.getByRole('complementary', { name: 'Miembros del servidor' });
    const row = members.getByRole('button', { name: /Ana/ });
    await expect(row.getByText('Jugando a Dead by Daylight')).toBeVisible({ timeout: 10_000 });

    await row.click();
    await openProfileDialog(luisPage, 'Ana');
    const profile = luisPage.getByRole('dialog');
    await expect(profile.getByText('Jugando ahora', { exact: true })).toBeVisible();
    await expect(profile.getByText('Dead by Daylight')).toBeVisible();
    await expect(profile.getByText('Desde hace 25 min')).toBeVisible();
    await luisPage.keyboard.press('Escape');
  });

  await test.step('switching games shows right away', async () => {
    desktop.play('Minecraft', Date.now());
    const members = luisPage.getByRole('complementary', { name: 'Miembros del servidor' });
    await expect(members.getByText('Jugando a Minecraft')).toBeVisible();
    await expect(members.getByText('Jugando a Dead by Daylight')).toHaveCount(0);
  });

  await test.step('Ana turns off "Show what you’re playing" and Luis stops seeing it', async () => {
    const anaContext = await browser.newContext();
    const anaPage = await anaContext.newPage();
    await signIn(anaPage, ana);
    await anaPage.goto('/messages');
    await anaPage.getByRole('button', { name: 'Ajustes' }).click();
    const settings = anaPage.getByRole('dialog', { name: 'Ajustes' });
    await settings.getByRole('tab', { name: 'Privacidad' }).click();
    const toggle = settings.getByRole('switch', { name: 'Mostrar a qué juegas' });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();

    const members = luisPage.getByRole('complementary', { name: 'Miembros del servidor' });
    await expect(members.getByText('Jugando a Minecraft')).toHaveCount(0, { timeout: 10_000 });

    // Even if the desktop keeps sending it, the server doesn't hand it out.
    desktop.play('Factorio', Date.now());
    await luisPage.waitForTimeout(1_000);
    await expect(members.getByText(/Jugando a/)).toHaveCount(0);

    // Not even after reloading: it isn't anywhere to get it from.
    await luisPage.reload();
    await expect(members.getByRole('button', { name: /Ana/ })).toBeVisible();
    await expect(luisPage.getByText(/Jugando a/)).toHaveCount(0);
    await anaContext.close();
  });

  desktop.close();
  await luisContext.close();
});

test('in the browser, Settings › Games explains it and leads to the app', async ({
  page,
  request,
}) => {
  const me = await createUser(request, 'Bea');
  await signIn(page, me);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });

  // Through the search box, as anyone would look for it.
  await settings.getByRole('combobox', { name: 'Buscar en los ajustes' }).fill('juegos');
  await page.keyboard.press('Enter');
  await expect(settings.getByRole('heading', { name: 'Juegos', exact: true })).toBeVisible();

  await expect(
    settings.getByText(/Desde el navegador no se puede saber a qué juegas/),
  ).toBeVisible();
  await expect(settings.getByRole('link', { name: 'Descargar la app' })).toHaveAttribute(
    'href',
    /\/es\/download\/$/,
  );
  await expect(settings.getByText('Tus juegos', { exact: true })).toBeVisible();
  // Adding is picking among what's open: only on desktop.
  await expect(settings.getByRole('button', { name: 'Añadir', exact: true })).toHaveCount(0);
});
