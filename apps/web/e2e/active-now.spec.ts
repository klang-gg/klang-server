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
 * "Active now", the right column of Friends (docs/00, docs/08): what your friends are
 * doing arrives live, without reloading, and it only shows the call of a channel you can see.
 *
 * Ana doesn't use the browser: what her app would do (say what she's playing, op 3; join
 * voice, op 4) is sent by a hand-made connection to the gateway.
 */
test.use({
  // The column shows from 1280 px up.
  viewport: { width: 1440, height: 900 },
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
  permissions: ['microphone'],
});

const VIEW_CHANNEL = '1';

interface ApiResponse {
  readonly id: string;
  readonly code?: string;
  readonly channels?: readonly { id: string; type: string }[];
  readonly roles?: readonly { id: string; isEveryone: boolean }[];
}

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
  expect(response.ok()).toBe(true);
}

async function fetchApi(
  ctx: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PUT',
  path: string,
  data: object = {},
): Promise<ApiResponse> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json().catch(() => ({}))) as ApiResponse;
}

/** What someone's app would do: connect, say what they're playing and join voice. */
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

  return {
    play(name: string | null): void {
      socket.send(
        JSON.stringify({
          op: 3,
          d: {
            activity:
              name === null ? null : { name, gameId: null, startedAt: Date.now() - 25 * 60_000 },
          },
        }),
      );
    },
    joinVoice(guildId: string, channelId: string | null): void {
      socket.send(
        JSON.stringify({ op: 4, d: { guildId, channelId, selfMute: true, selfDeaf: false } }),
      );
    },
    close(): void {
      socket.close();
    },
  };
}

/**
 * Ana (registered, owner) with a server, an open voice channel (`Charla`) and another one
 * that `@everyone` can't see (`Sala privada`), and Luis inside through an invite.
 */
async function setUp() {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });

  const server = await fetchApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'La peña' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const everyone = server.roles?.find((r) => r.isEveryone)?.id ?? '';
  const chat = await fetchApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const privateRoom = await fetchApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Sala privada',
  });
  await fetchApi(ca, ana, 'PUT', `/api/v1/channels/${privateRoom.id}/permissions/${everyone}`, {
    targetType: 'role',
    allow: '0',
    deny: VIEW_CHANNEL,
  });
  const invite = await fetchApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`);
  await fetchApi(cb, luis, 'POST', `/api/v1/invites/${invite.code ?? ''}`);

  return { ca, cb, ana, luis, server: server.id, chat: chat.id, privateRoom: privateRoom.id };
}

test('Luis sees live what Ana is playing and which call she is in, and joins', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ca, cb, ana, luis, server, chat } = await setUp();

  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  await signIn(page, luis);
  await page.goto('/messages');

  const column = page.getByRole('complementary', { name: 'Activo ahora' });
  await expect(column.getByText('Ahora mismo está todo tranquilo')).toBeVisible();

  // Ana starts playing: her card shows up, with the game and since when.
  const anaApp = await appOf(ca, ana);
  anaApp.play('Hades');
  const game = column.getByRole('button', { name: 'Ana, jugando a Hades' });
  await expect(game).toBeVisible();
  await expect(game).toContainText('Desde hace 25 min');

  // She joins Charla: the call replaces the game card, with the channel, the server and
  // Ana inside (with her game).
  anaApp.joinVoice(server, chat);
  const call = column.getByRole('article', { name: 'Llamada en Charla' });
  await expect(call).toBeVisible();
  await expect(call).toContainText('La peña');
  await expect(call.getByText('Ana', { exact: true })).toBeVisible();
  await expect(call).toContainText('Hades');
  await expect(game).toHaveCount(0);

  // One click and Luis is in (with real LiveKit).
  await call.getByRole('button', { name: 'Unirse' }).click();
  await expect(call.getByText('Estás dentro')).toBeVisible({ timeout: 20_000 });
  await expect(call).toContainText('Y 1 persona más');

  // Ana leaves voice and stops playing: the column is calm again.
  anaApp.joinVoice(server, null);
  anaApp.play(null);
  await expect(call).toHaveCount(0);
  await expect(column.getByText('Ahora mismo está todo tranquilo')).toBeVisible();

  anaApp.close();
  await context.close();
  await ca.dispose();
  await cb.dispose();
});

test("the call of a channel you can't see doesn't show; what she's playing does", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const { ca, cb, ana, luis, server, privateRoom } = await setUp();

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, luis);
  await page.goto('/messages');
  const column = page.getByRole('complementary', { name: 'Activo ahora' });
  await expect(column.getByText('Ahora mismo está todo tranquilo')).toBeVisible();

  // Ana joins the room Luis can't see and starts playing: Luis sees the game, nothing else.
  const anaApp = await appOf(ca, ana);
  anaApp.joinVoice(server, privateRoom);
  anaApp.play('Celeste');
  await expect(column.getByRole('button', { name: 'Ana, jugando a Celeste' })).toBeVisible();
  await expect(column.getByRole('article')).toHaveCount(0);
  await expect(column).not.toContainText('Sala privada');

  anaApp.close();
  await context.close();
  await ca.dispose();
  await cb.dispose();
});

test('a friend you share nothing with also gets it live', async ({ browser }) => {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const bea = await createUser(cb, 'Bea');
  // No server or DM in common: only the friendship.
  await makeFriends({ context: ca, user: ana }, { context: cb, user: bea });

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, bea);
  await page.goto('/messages');
  const column = page.getByRole('complementary', { name: 'Activo ahora' });
  await expect(column.getByText('Ahora mismo está todo tranquilo')).toBeVisible();

  const anaApp = await appOf(ca, ana);
  anaApp.play('Hollow Knight');
  await expect(column.getByRole('button', { name: 'Ana, jugando a Hollow Knight' })).toBeVisible();
  anaApp.play(null);
  await expect(column.getByText('Ahora mismo está todo tranquilo')).toBeVisible();

  anaApp.close();
  await context.close();
  await ca.dispose();
  await cb.dispose();
});

/**
 * The header next to the column (docs/08: the tabs are checked in German and Russian). At
 * 1280 px the column takes 320 px: the title stays whole, "Add friend" becomes an icon
 * with its name (for the tooltip and screen readers), and nothing is cut at the edge. At
 * 1440 px there's room for the label again.
 */
test('the Friends header fits next to "Active now", also in German and Russian', async ({
  browser,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  const cases = [
    { locale: 'es-ES', width: 1280, title: 'Amigos', add: 'Añadir amigo', label: false },
    { locale: 'de-DE', width: 1280, title: 'Freunde', add: 'Freund hinzufügen', label: false },
    { locale: 'ru-RU', width: 1280, title: 'Друзья', add: 'Добавить в друзья', label: false },
    { locale: 'es-ES', width: 1440, title: 'Amigos', add: 'Añadir amigo', label: true },
  ];
  for (const { locale, width, title, add, label } of cases) {
    const context = await browser.newContext({ locale, viewport: { width, height: 800 } });
    const page = await context.newPage();
    await signIn(page, ana);
    await page.goto('/messages');
    const heading = page.getByRole('heading', { level: 1, name: title });
    await expect(heading).toBeVisible();
    // Whole, not `Amig…`.
    expect(await heading.evaluate((h) => h.scrollWidth <= h.clientWidth)).toBe(true);

    const addTab = page.getByRole('tab', { name: add });
    await expect(addTab).toBeVisible();
    const header = page.locator('header').filter({ has: heading });
    const [tabBox, headerBox] = [await addTab.boundingBox(), await header.boundingBox()];
    if (!tabBox || !headerBox) throw new Error('no boxes');
    // Inside the header, not clipped at its edge (it was `Añadi`).
    expect(tabBox.x + tabBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width);
    if (label) {
      await expect(addTab).toHaveText(add);
    } else {
      expect(Math.round(tabBox.width)).toBe(32);
      await addTab.hover();
      await expect(page.getByRole('tooltip', { name: add })).toBeVisible();
    }
    await context.close();
  }
});
