import { landscape } from './utils/images.js';
import { sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
} from './utils/test.js';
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
 * Game covers (docs/02, game covers; docs/08, game cover): with a
 * cover, the image in your card's bar, in the profile others see and in Settings › Games;
 * without one, or if it doesn't load, the gamepad in the same slot.
 *
 * Without IGDB keys there's no matching: the covers are put in the database by hand, which is
 * what the sweep would leave, and images.igdb.com's images are served by the test. Ana's game
 * is sent by a hand-made connection to the gateway, like her desktop app.
 */
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const WITH_COVER = `coe2e${suffix}`;
/** One IGDB no longer has: the image fails. */
const BROKEN = `corota${suffix}`;

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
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

/** A catalogue game, with the cover the sweep would have given it. */
function catalogueGame(name: string, cover: string | null): string {
  const id = `9${String(Date.now())}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
  sql(
    `INSERT INTO games (id, name, executables, igdb_id, igdb_cover, igdb_checked_at)
     VALUES (${id}, '${name}', '[]', ${cover === null ? 'NULL' : '1'}, ${cover === null ? 'NULL' : `'${cover}'`}, now());`,
  );
  return id;
}

async function desktopOf(ctx: APIRequestContext, user: TestUser) {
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
    play(name: string, gameId: string | null): void {
      socket.send(
        JSON.stringify({
          op: 3,
          d: { activity: { name, gameId, startedAt: Date.now() - 12 * 60_000 } },
        }),
      );
    },
    close(): void {
      socket.close();
    },
  };
}

/** A fake images.igdb.com: a painted cover for the ones that exist, and a failure for the broken one. */
async function serveCovers(context: BrowserContext, image: Buffer): Promise<string[]> {
  const requested: string[] = [];
  await context.route('https://images.igdb.com/**', async (route) => {
    requested.push(route.request().url());
    if (route.request().url().includes(BROKEN)) await route.abort('failed');
    else await route.fulfill({ status: 200, contentType: 'image/png', body: image });
  });
  return requested;
}

/** The tile has the cover really loaded, not an empty slot. */
async function withCoverLoaded(tile: Locator): Promise<void> {
  await expect(tile).toHaveAttribute('data-game-tile', 'cover');
  const image = tile.locator('img');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  await expect(image).toHaveCSS('opacity', '1');
}

async function withGamepad(tile: Locator): Promise<void> {
  await expect(tile).toHaveAttribute('data-game-tile', 'gamepad');
  await expect(tile.locator('img')).toHaveCount(0);
  await expect(tile.locator('svg')).toBeVisible();
}

test("with a cover the image shows; without one, or if it doesn't load, the gamepad in the same slot", async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });

  // A server of Ana's with Luis: through it each one gets the other's presence (and Ana, her
  // own, which is what her card shows in the browser).
  const asAna = async (path: string, data: object = {}) =>
    (await (
      await ca.post(`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data })
    ).json()) as { id: string; code: string; channels: { id: string }[] };
  const server = await asAna('/api/v1/guilds', { name: 'Portadas' });
  const general = server.channels[0]?.id ?? '';
  const { code } = await asAna(`/api/v1/channels/${general}/invites`);
  await cb.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });

  const withCover = catalogueGame(`Hades ${suffix}`, WITH_COVER);
  const broken = catalogueGame(`Roto ${suffix}`, BROKEN);

  const anaContext = await browser.newContext();
  const anaPage = await anaContext.newPage();
  await signIn(anaPage, ana);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  const image = await landscape(anaPage, 264, 374);
  const requestedByAna = await serveCovers(anaContext, image);

  const luisContext = await browser.newContext();
  const luisPage = await luisContext.newPage();
  await serveCovers(luisContext, image);
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  const desktop = await desktopOf(ca, ana);
  const bar = anaPage.locator('[data-game-bar]');
  const barTile = bar.locator('[data-game-tile]');

  await test.step("in your card's bar, the cover instead of the gamepad", async () => {
    desktop.play(`Hades ${suffix}`, withCover);
    await expect(bar.getByText(`Hades ${suffix}`)).toBeVisible({ timeout: 10_000 });
    await withCoverLoaded(barTile);
    expect(await barTile.boundingBox()).toMatchObject({ width: 32, height: 32 });
    // IGDB's small size, cropped to the centre, and without saying where it's viewed from.
    expect(requestedByAna.some((url) => url.endsWith(`/t_thumb/${WITH_COVER}.jpg`))).toBe(true);
    await expect(barTile.locator('img')).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  await test.step('in the profile Luis sees, "Playing now" with the large cover', async () => {
    const members = luisPage.getByRole('complementary', { name: 'Miembros del servidor' });
    const row = members.getByRole('button', { name: /Ana/ });
    await expect(row.getByText(`Jugando a Hades ${suffix}`)).toBeVisible({ timeout: 10_000 });
    // In the row, the usual small gamepad: no image.
    await expect(row.locator('img[src*="images.igdb.com"]')).toHaveCount(0);

    await row.click();
    await openProfileDialog(luisPage, 'Ana');
    const profile = luisPage.getByRole('dialog').locator('[data-profile-game]');
    // The current one is the tab's main thing: the whole cover (`cover_big`), large and
    // vertical like the game's box, not the rows' cropped tile.
    const large = profile.locator('[data-big-cover]');
    await expect(large).toHaveAttribute('data-big-cover', 'cover');
    await expect
      .poll(() =>
        large
          .locator('img')
          .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true);
    await expect
      .poll(async () => {
        const box = await large.boundingBox();
        return box && [Math.round(box.width), Math.round(box.height)];
      })
      .toEqual([96, 128]);
    await expect(large.locator('img')).toHaveAttribute(
      'src',
      `https://images.igdb.com/igdb/image/upload/t_cover_big/${WITH_COVER}.jpg`,
    );
    await luisPage.keyboard.press('Escape');
  });

  await test.step("if the cover doesn't load, the gamepad, without changing size", async () => {
    desktop.play(`Roto ${suffix}`, broken);
    await expect(bar.getByText(`Roto ${suffix}`)).toBeVisible({ timeout: 10_000 });
    await withGamepad(barTile);
    expect(await barTile.boundingBox()).toMatchObject({ width: 32, height: 32 });
  });

  await test.step("a game without a cover (a custom one IGDB doesn't have): the gamepad", async () => {
    desktop.play(`Algo mío ${suffix}`, null);
    await expect(bar.getByText(`Algo mío ${suffix}`)).toBeVisible({ timeout: 10_000 });
    await withGamepad(barTile);
  });

  await test.step("in Settings › Games, your games' covers, the gamepad without one, and the attribution", async () => {
    // A renamed catalogue one (it carries its cover) and a custom one that wasn't found.
    for (const game of [
      { name: 'Mi Hades', executable: `hades-${suffix}.exe`, gameId: withCover },
      { name: 'Mi cosa', executable: `cosa-${suffix}.exe` },
    ]) {
      const added = await ca.post(`${API}/api/v1/users/@me/games`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: game,
      });
      expect(added.ok()).toBe(true);
    }
    await anaPage.getByRole('button', { name: 'Ajustes' }).click();
    const settings = anaPage.getByRole('dialog', { name: 'Ajustes' });
    await settings.getByRole('tab', { name: 'Juegos' }).click();
    const yours = settings.getByRole('list', { name: 'Tus juegos' });
    await withCoverLoaded(
      yours.getByRole('listitem').filter({ hasText: 'Mi Hades' }).locator('[data-game-tile]'),
    );
    await withGamepad(
      yours.getByRole('listitem').filter({ hasText: 'Mi cosa' }).locator('[data-game-tile]'),
    );
    await expect(settings.getByText('Datos de juegos:')).toBeVisible();
    await expect(settings.getByRole('link', { name: 'IGDB.com' })).toHaveAttribute(
      'href',
      'https://www.igdb.com',
    );
  });

  desktop.close();
  sql(`DELETE FROM games WHERE id IN (${withCover}, ${broken});`);
  await anaContext.close();
  await luisContext.close();
});
