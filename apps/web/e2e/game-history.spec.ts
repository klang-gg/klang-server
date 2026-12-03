import { sql } from './utils/staff.js';
import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import {
  API,
  GATEWAY,
  ORIGIN,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
  openProfileDialog,
} from './utils/users.js';

/**
 * The profile's "Activity" tab (docs/02, `user_recent_games`; docs/08): at the top and large,
 * the current game; below, what they've played and when ("3 hours ago"), never for how long.
 * And in Settings › Privacy, "Show what you’ve played" and "Clear my game history".
 *
 * Ana's game is sent by a hand-made connection to the gateway, like her desktop app (op 3).
 * What happened hours or days ago is seeded in the database: waiting isn't an option.
 */
const MINUTE = 60_000;
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function post<T>(
  context: APIRequestContext,
  user: TestUser,
  path: string,
  data: unknown = {},
): Promise<T> {
  const response = await context.post(`${API}${path}`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()) as T;
}

/** Creating servers is for registered accounts (docs/00). */
async function registered(context: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(context, name);
  const extra = `${suffix}${Math.random().toString(36).slice(2, 5)}`;
  await post(context, user, '/api/v1/users/@me/claim', {
    username: `e2e${extra}`,
    displayName: name,
    email: `e2e${extra}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  return { ...user, username: `e2e${extra}` };
}

/** A server of Ana's with Luis inside: profiles are opened from its member list. */
async function serverWith(
  ca: APIRequestContext,
  ana: TestUser,
  cl: APIRequestContext,
  luis: TestUser,
): Promise<{ id: string; general: string }> {
  const server = await post<{ id: string; channels: { id: string; type: string }[] }>(
    ca,
    ana,
    '/api/v1/guilds',
    { name: 'Partidas' },
  );
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = await post<{ code: string }>(ca, ana, `/api/v1/channels/${general}/invites`);
  await post(cl, luis, `/api/v1/invites/${code}`);
  return { id: server.id, general };
}

/** What someone's desktop app would do: connect and say what they're playing. */
async function desktopOf(ctx: APIRequestContext, user: TestUser) {
  const { token } = await post<{ token: string }>(ctx, user, '/api/v1/gateway/ticket');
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
    play(name: string, since: number): void {
      socket.send(
        JSON.stringify({
          op: 3,
          d: { activity: { name, gameId: null, startedAt: since } },
        }),
      );
    },
    stopPlaying(): void {
      socket.send(JSON.stringify({ op: 3, d: { activity: null } }));
    },
    close(): void {
      socket.close();
    },
  };
}

/** A custom game that `user` played `interval` ago (in SQL: `3 hours`, `4 days`). */
function seed(user: TestUser, name: string, interval: string): void {
  const id = `${String(Date.now())}${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
  sql(
    `INSERT INTO user_recent_games (id, user_id, game_id, name, cover, last_played_at)
     VALUES (${id}, ${user.id}, NULL, '${name}', NULL, now() - interval '${interval}');`,
  );
}

async function openProfile(page: Page, server: { id: string; general: string }, name: string) {
  await page.goto(`/servers/${server.id}/${server.general}`);
  await page
    .getByRole('complementary', { name: 'Miembros del servidor' })
    .getByText(name, { exact: true })
    .click();
  await openProfileDialog(page, name);
  const profile = page.getByRole('dialog', { name, exact: true });
  await expect(profile.getByRole('tab', { name: 'Actividad' })).toBeVisible();
  return profile;
}

test('the "Activity" tab: the current one, highlighted, and the recent ones with "… ago"', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const server = await serverWith(ca, ana, cl, luis);

  const earlier = `Antes ${suffix}`;
  const current = `Ahora ${suffix}`;
  seed(ana, `Tarde ${suffix}`, '3 hours');
  seed(ana, `Semana ${suffix}`, '4 days');
  // The current one was also played yesterday: it isn't repeated below.
  seed(ana, current, '1 day');

  // A half-hour session that ends when another game is opened: that one is recorded by the
  // gateway.
  const desktop = await desktopOf(ca, ana);
  desktop.play(earlier, Date.now() - 30 * MINUTE);
  desktop.play(current, Date.now() - 25 * MINUTE);

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, luis);
  const profile = await openProfile(page, server, 'Ana');

  await test.step('at the top and large, the current game with how long it has been on', async () => {
    const now = profile.locator('[data-profile-game]');
    await expect(now.getByText('Jugando ahora')).toBeVisible({ timeout: 10_000 });
    await expect(now.getByText(current)).toBeVisible();
    await expect(now.getByText('Desde hace 25 min')).toBeVisible();
    // Without a cover, the gamepad in the large slot: 96 × 128, more than any row.
    const cover = now.locator('[data-big-cover]');
    await expect(cover).toHaveAttribute('data-big-cover', 'gamepad');
    // After the dialog's entrance (which scales): it's measured once it's still.
    await expect
      .poll(async () => {
        const box = await cover.boundingBox();
        return box && { width: Math.round(box.width), height: Math.round(box.height) };
      })
      .toEqual({ width: 96, height: 128 });
  });

  await test.step('below, the recent ones: only when, and without repeating the current one', async () => {
    const recent = profile.locator('[data-recent-games]');
    await expect(profile.getByRole('heading', { name: 'Jugado recientemente' })).toBeVisible();
    const rows = recent.locator('[data-recent-game]');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText(earlier);
    await expect(rows.nth(0)).toContainText('ahora');
    await expect(rows.nth(1)).toContainText(`Tarde ${suffix}`);
    await expect(rows.nth(1)).toContainText('hace 3 horas');
    await expect(rows.nth(2)).toContainText(`Semana ${suffix}`);
    await expect(rows.nth(2)).toContainText('hace 4 días');
    await expect(recent.getByText(current)).toHaveCount(0);
    // Not a single duration: neither "min" nor "h" in the recent ones. With the number as a
    // standalone word (`\b` before it): the names' random suffix could end in "9h" and it
    // counted.
    await expect(recent.getByText(/\b\d+\s*(min|h)\b/)).toHaveCount(0);
    // More discreet than the current one: each row's tile is the small one.
    const tile = await rows.nth(0).locator('[data-game-tile]').boundingBox();
    expect([Math.round(tile?.width ?? 0), Math.round(tile?.height ?? 0)]).toEqual([32, 32]);
  });

  await test.step('when they stop playing, the current one moves to the recent ones without closing the profile', async () => {
    desktop.stopPlaying();
    await expect(profile.locator('[data-profile-game]')).toHaveCount(0, { timeout: 10_000 });
    const first = profile.locator('[data-recent-game]').first();
    await expect(first).toContainText(current, { timeout: 10_000 });
    await expect(first).toContainText('ahora');
  });

  desktop.close();
  await context.close();
});

test('with nothing played, the usual empty state', async ({ browser, playwright }) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const server = await serverWith(ca, ana, cl, luis);

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, luis);
  const profile = await openProfile(page, server, 'Ana');
  await expect(profile.getByText('No está jugando a nada ni ha jugado últimamente.')).toBeVisible();
  await expect(profile.locator('[data-recent-games]')).toHaveCount(0);
  await context.close();
});

test('Privacy: "Show what you’ve played" and "Clear my game history"', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const server = await serverWith(ca, ana, cl, luis);
  seed(ana, `Mío ${suffix}`, '2 hours');

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, ana);

  await test.step("your own profile shows what you've played", async () => {
    const profile = await openProfile(page, server, 'Ana');
    await expect(profile.locator('[data-recent-game]')).toContainText(`Mío ${suffix}`);
    await page.keyboard.press('Escape');
  });

  await page.goto('/settings/privacy');
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  const toggle = settings.getByRole('switch', { name: 'Mostrar a qué has jugado' });

  await test.step('right below "Show what you’re playing", on by default', async () => {
    await expect(toggle).toBeChecked();
    const rows = settings.locator('[data-setting]');
    const keys = await rows.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-setting')),
    );
    expect(keys.indexOf('show-recent-games')).toBe(keys.indexOf('show-game') + 1);
  });

  await test.step("off, it's neither shown (not even to you) nor saved", async () => {
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect
      .poll(() => sql(`SELECT show_recent_games FROM user_settings WHERE user_id = ${ana.id};`))
      .toBe('f');
    const response = await ca.get(`${API}/api/v1/users/${ana.id}/recent-games`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    });
    expect(await response.json()).toEqual({ games: [] });
    await toggle.click();
    await expect(toggle).toBeChecked();
  });

  await test.step('"Clear my game history", with confirmation', async () => {
    await settings.getByRole('button', { name: 'Borrar mi historial de juegos' }).click();
    const confirm = page.getByRole('dialog', { name: '¿Borrar tu historial de juegos?' });
    await confirm.getByRole('button', { name: 'Borrar el historial' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(settings.getByText('Historial borrado.')).toBeVisible();
    expect(sql(`SELECT count(*) FROM user_recent_games WHERE user_id = ${ana.id};`)).toBe('0');
  });

  await context.close();
});
