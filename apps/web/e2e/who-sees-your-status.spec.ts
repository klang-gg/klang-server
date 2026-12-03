import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import {
  API,
  GATEWAY,
  ORIGIN,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * "Who can see your status" (Klang 0.0.28, R6; docs/07, acceptance 4): with "Friends only",
 * Marta, who shares a server with Ana and isn't her friend, sees her offline and without her
 * game; Luis, her friend in the same server, sees her online. With "People you share a server
 * with", the other way round: Marta sees her, and Olga, a friend who shares nothing with her,
 * doesn't. Two sessions on each side (Ana's browser and her desktop app, which plays; two tabs
 * each for Luis and Marta), and a RESUME in the middle (Marta loses the network and comes back).
 *
 * Ana's desktop app is a hand-made connection to the gateway (op 3), as in active-now.spec.ts.
 */
test.use({
  // "Active now", where Olga sees what Ana plays, shows from 1280 px up.
  viewport: { width: 1440, height: 900 },
});

async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@example.com`,
      password: 'a-long-enough-password',
    },
  });
  expect(response.ok()).toBe(true);
}

async function post(
  ctx: APIRequestContext,
  user: TestUser,
  path: string,
  data: object = {},
): Promise<Record<string, unknown>> {
  const response = await ctx.post(`${API}${path}`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `POST ${path}`).toBe(true);
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

/** What Ana's desktop app does: connect and say what she's playing. */
async function appOf(ctx: APIRequestContext, user: TestUser) {
  const { token } = (await (
    await ctx.post(`${API}/api/v1/gateway/ticket`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: {},
    })
  ).json()) as { token: string };
  const socket = new WebSocket(GATEWAY);
  await new Promise<void>((resolve, reject) => {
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
  // The heartbeat, so the gateway doesn't take the app for dead during the RESUME's wait.
  const beat = setInterval(() => {
    socket.send(JSON.stringify({ op: 1, d: null }));
  }, 20_000);
  return {
    play(name: string): void {
      socket.send(
        JSON.stringify({
          op: 3,
          d: { activity: { name, gameId: null, startedAt: Date.now() - 10 * 60_000 } },
        }),
      );
    },
    close(): void {
      clearInterval(beat);
      socket.close();
    },
  };
}

test('only friends, then only servers: each one sees what the setting lets them see', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const [ca, cl, cm, co] = await Promise.all([
    apiRequest.newContext(),
    apiRequest.newContext(),
    apiRequest.newContext(),
    apiRequest.newContext(),
  ]);
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Marta');
  const olga = await createUser(co, 'Olga');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await makeFriends({ context: ca, user: ana }, { context: co, user: olga });

  const server = await post(ca, ana, '/api/v1/guilds', { name: 'La peña' });
  const serverId = String(server['id']);
  const general =
    (server['channels'] as { id: string; type: string }[]).find((c) => c.type === 'text')?.id ?? '';
  const invite = await post(ca, ana, `/api/v1/channels/${general}/invites`);
  await post(cl, luis, `/api/v1/invites/${String(invite['code'])}`);
  await post(cm, marta, `/api/v1/invites/${String(invite['code'])}`);

  // Ana's two sessions: her desktop app, which is playing, and her browser.
  const anaApp = await appOf(ca, ana);
  anaApp.play('Hades');
  const anaContext = await browser.newContext();
  const anaPage = await anaContext.newPage();
  await signIn(anaPage, ana);

  // Two tabs each for Luis and Marta, on the server; Olga, on her friends.
  const tabsOf = async (user: TestUser) => {
    const context = await browser.newContext();
    const first = await context.newPage();
    await signIn(first, user);
    const second = await context.newPage();
    for (const page of [first, second]) await page.goto(`/servers/${serverId}/${general}`);
    return { context, pages: [first, second] };
  };
  const luisTabs = await tabsOf(luis);
  const martaTabs = await tabsOf(marta);
  const olgaContext = await browser.newContext();
  const olgaPage = await olgaContext.newPage();
  await signIn(olgaPage, olga);
  await olgaPage.goto('/messages');

  /** Ana in a members list: online with her game, or offline and without it. */
  const expectAna = async (page: (typeof luisTabs.pages)[number], seen: boolean): Promise<void> => {
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
    const offline = members.getByRole('heading', { name: /^Desconectados/ });
    const anaRow = members.getByRole('listitem').filter({ hasText: 'Ana' });
    if (seen) {
      await expect(anaRow).toContainText('Jugando a Hades');
      await expect(offline).toHaveCount(0);
    } else {
      await expect(offline).toHaveText(/Desconectados — 1/);
      await expect(anaRow).not.toContainText('Jugando a');
    }
  };
  const activeNow = olgaPage.getByRole('complementary', { name: 'Activo ahora' });
  const anaPlaying = activeNow.getByRole('button', { name: 'Ana, jugando a Hades' });

  await test.step('everyone, as before: the three of them see Ana playing', async () => {
    for (const page of [...luisTabs.pages, ...martaTabs.pages]) await expectAna(page, true);
    await expect(anaPlaying).toBeVisible();
  });

  const pick = async (option: string): Promise<void> => {
    await anaPage.goto('/settings/privacy');
    const group = anaPage
      .getByRole('dialog', { name: 'Ajustes' })
      .getByRole('group', { name: 'Quién ve tu estado' });
    await group.getByText(option, { exact: true }).click();
    await expect(group.getByRole('radio', { name: option })).toBeChecked();
  };

  await test.step('only friends: Luis sees her; Marta, offline and without her game', async () => {
    await pick('Solo amigos');
    // The line that doesn't promise more than it does.
    await expect(
      anaPage.getByText('Tus mensajes, estar en un canal de voz y el «está escribiendo»', {
        exact: false,
      }),
    ).toBeVisible();
    for (const page of luisTabs.pages) await expectAna(page, true);
    for (const page of martaTabs.pages) await expectAna(page, false);
    await expect(anaPlaying).toBeVisible();
  });

  await test.step('Marta loses the network and resumes: still offline, even after a change', async () => {
    await martaTabs.context.setOffline(true);
    // The heartbeat deadline passes: the previous connection is taken for dead.
    await martaTabs.pages[0]?.waitForTimeout(12_000);
    await martaTabs.context.setOffline(false);
    anaApp.play('Hades');
    for (const page of martaTabs.pages) await expectAna(page, false);
    // A new READY (a reload) is computed for her too.
    await martaTabs.pages[1]?.reload();
    if (martaTabs.pages[1]) await expectAna(martaTabs.pages[1], false);
    for (const page of luisTabs.pages) await expectAna(page, true);
  });

  await test.step('only servers: Marta and Luis see her; Olga, who shares no server, does not', async () => {
    await pick('Gente con la que compartes servidor');
    for (const page of [...luisTabs.pages, ...martaTabs.pages]) await expectAna(page, true);
    await expect(anaPlaying).toHaveCount(0);
    // Nor after reloading.
    await olgaPage.reload();
    await expect(activeNow).toBeVisible();
    await expect(anaPlaying).toHaveCount(0);
  });

  await test.step('back to everyone: Olga sees her playing again', async () => {
    await pick('Todos');
    await expect(anaPlaying).toBeVisible();
  });

  anaApp.close();
  for (const context of [anaContext, luisTabs.context, martaTabs.context, olgaContext]) {
    await context.close();
  }
  for (const ctx of [ca, cl, cm, co]) await ctx.dispose();
});

test('hiding what you have in common: nobody else gets your mutual servers and friends', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const [ca, cl] = await Promise.all([apiRequest.newContext(), apiRequest.newContext()]);
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });

  const anaContext = await browser.newContext();
  const anaPage = await anaContext.newPage();
  await signIn(anaPage, ana);
  await anaPage.goto('/settings/privacy');
  const toggle = anaPage
    .getByRole('dialog', { name: 'Ajustes' })
    .getByRole('switch', { name: 'Mostrar servidores y amigos en común en mi perfil' });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();

  // The API decides: what Luis gets of Ana is empty.
  await expect(async () => {
    const response = await cl.get(`${API}/api/v1/users/${ana.id}/mutuals`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
    });
    expect(await response.json()).toEqual({ mutualGuilds: [], mutualFriends: [] });
  }).toPass({ timeout: 5_000 });

  await toggle.click();
  await expect(toggle).toBeChecked();
  await anaContext.close();
  for (const ctx of [ca, cl]) await ctx.dispose();
});
