import { eq, inArray, schema } from '@klang/db';
import { generate, type UserGame } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from '../db.js';
import { env } from '../env.js';
import { compactCatalog, refreshCovers } from '../games.js';
import { buildServer } from '../server.js';
import { valkey } from '../valkey.js';

import { TOKEN_KEY, createIgdbClient, type IgdbClient } from './client.js';
import { startFakeIgdb, type FakeData, type FakeIgdb } from './fake.js';

import { prefixedStore, valkeyStore, waitForBackgroundSearches, setIgdbClient } from './index.js';

/** Its own IGDB keys in Valkey, apart from those of the development API (token and pace). */
const PREFIX = 'prueba:portadas:';

/**
 * Covers against Postgres, Valkey and a mocked IGDB (simulado.ts, a local server shaped
 * like the real one): matching by Discord, by Steam and by name, the doubtful ones left
 * without a cover, not repeating what was already checked, renewal by id, the compact
 * catalog with its cover and custom games looked up when they're saved.
 *
 * Needs the infrastructure up, like juegos.test.ts.
 */
const suffix = Date.now().toString(36);
const DISCORD_SOURCE = 99;
const ids = {
  byDiscord: generate(),
  bySteam: generate(),
  byName: generate(),
  doubtful: generate(),
  onlyDlc: generate(),
};
/** The pass, limited to the test's games: the rest of the database isn't touched. */
const ONLY_THE_TEST = { onlyThese: { games: Object.values(ids), ownGames: [] } };
const discordId = BigInt(`9${String(Date.now()).padStart(17, '0')}`);
const steamAppId = 900_000 + Math.floor(Math.random() * 90_000);

function data(discordCover = 'cod1scord'): FakeData {
  return {
    sources: [
      { id: 1, name: 'Steam' },
      { id: DISCORD_SOURCE, name: 'Discord' },
    ],
    games: [
      { id: 101, name: `Valor ${suffix}`, cover: discordCover },
      { id: 102, name: `Otro nombre en IGDB ${suffix}`, cover: 'costeam1' },
      { id: 103, name: `Hades X${suffix}`, cover: 'conombre1' },
      // Two with the same name: doubtful.
      { id: 104, name: `Doom ${suffix}`, cover: 'codoom93' },
      { id: 105, name: `Doom ${suffix}`, cover: 'codoom16' },
      // Only a DLC with that name.
      { id: 106, name: `Pase ${suffix}`, cover: 'codlc', gameType: 1 },
      // What a custom game finds, through an alternative name.
      {
        id: 107,
        name: `Mi juego raro ${suffix}`,
        cover: 'copropio',
        alternativeNames: [`Raro ${suffix}`],
      },
    ],
    externalGames: [
      { source: DISCORD_SOURCE, uid: String(discordId), game: 101 },
      { source: 1, uid: String(steamAppId), game: 102 },
    ],
  };
}

let igdb: FakeIgdb;
let client: IgdbClient;
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.9`;

/** The IGDB ids a `where id = (…)` query asks for. */
function requestedIds(body: string): number[] {
  const list = /where id = \(([^)]*)\)/.exec(body)?.[1] ?? '';
  return list
    .split(',')
    .map((id) => Number(id.trim()))
    .filter((id) => id > 0);
}

/**
 * Whether a request to IGDB asks about any game of this test: by its name (they all carry
 * the suffix), by its Discord or Steam ids, or by the IGDB ids the mock gives them. The
 * pass is limited to the test's games (`ONLY_THE_TEST`), but the lookup of a new game
 * from another test could happen at the same time: that's why we look at what belongs to
 * the test and not at the total number of requests.
 */
function isFromTheTest(body: string): boolean {
  if (body.toLowerCase().includes(suffix.toLowerCase())) return true;
  const external = [0n, 1n, 2n, 3n, 4n]
    .map((n) => String(discordId + n))
    .concat(String(steamAppId));
  if (external.some((uid) => body.includes(`"${uid}"`))) return true;
  return requestedIds(body).some((id) => id >= 101 && id <= 107);
}

async function row(id: bigint) {
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, id)).limit(1);
  return game;
}

beforeAll(async () => {
  igdb = await startFakeIgdb(data());
  await valkey.del(PREFIX + TOKEN_KEY);
  client = createIgdbClient({
    clientId: 'prueba',
    clientSecret: 'prueba',
    store: prefixedStore(valkeyStore(valkey), PREFIX),
    apiUrl: igdb.apiUrl,
    tokenUrl: igdb.tokenUrl,
    // The mock answers right away: without IGDB's pace, so as not to wait.
    perSecond: 10_000,
  });
  setIgdbClient(client);
  app = buildServer();
  await app.ready();

  const executables = [{ name: `prueba-${suffix}.exe`, os: 'win32' as const }];
  await db.insert(schema.games).values([
    { id: ids.byDiscord, discordId, name: `VALOR ${suffix}`, executables },
    {
      id: ids.bySteam,
      discordId: discordId + 1n,
      steamAppId,
      name: `Nombre de Discord ${suffix}`,
      executables,
    },
    // In capitals: it's also requested in title case ("Hades X…").
    {
      id: ids.byName,
      discordId: discordId + 2n,
      name: `HADES X${suffix}`,
      executables,
    },
    { id: ids.doubtful, discordId: discordId + 3n, name: `Doom ${suffix}`, executables },
    {
      id: ids.onlyDlc,
      discordId: discordId + 4n,
      name: `Pase ${suffix}`,
      executables,
    },
  ]);
});

afterAll(async () => {
  setIgdbClient(undefined);
  await db.delete(schema.games).where(inArray(schema.games.id, Object.values(ids)));
  await valkey.del(PREFIX + TOKEN_KEY);
  await app.close();
  await igdb.close();
});

describe('the catalog pass', () => {
  it('matches by Discord, by Steam and by name; the doubtful ones stay without a cover', async () => {
    const summary = await refreshCovers(client, ONLY_THE_TEST);
    expect(summary.byDiscord).toBeGreaterThanOrEqual(1);
    expect(summary.bySteam).toBeGreaterThanOrEqual(1);
    expect(summary.byName).toBeGreaterThanOrEqual(1);
    expect(summary.changesCatalog).toBe(true);

    expect(await row(ids.byDiscord)).toMatchObject({ igdbId: 101, igdbCover: 'cod1scord' });
    expect(await row(ids.bySteam)).toMatchObject({ igdbId: 102, igdbCover: 'costeam1' });
    expect(await row(ids.byName)).toMatchObject({ igdbId: 103, igdbCover: 'conombre1' });
    for (const id of [ids.doubtful, ids.onlyDlc]) {
      const game = await row(id);
      expect(game).toMatchObject({ igdbId: null, igdbCover: null });
      // Checked, even if nothing was found: it isn't repeated next week.
      expect(game?.igdbCheckedAt).toBeInstanceOf(Date);
    }

    // Discord ids go grouped: the test's five, in a single request.
    const externalRequests = igdb.received.filter((r) => r.endpoint === 'external_games');
    const withDiscordIds = externalRequests.filter((r) =>
      r.body.includes(`"${String(discordId)}"`),
    );
    expect(withDiscordIds).toHaveLength(1);
    expect(withDiscordIds[0]?.body).toContain(`external_game_source = ${String(DISCORD_SOURCE)}`);
    for (let n = 1n; n <= 4n; n += 1n) {
      expect(withDiscordIds[0]?.body).toContain(`"${String(discordId + n)}"`);
    }
    expect(externalRequests.filter((r) => r.body.includes(`"${String(steamAppId)}"`))).toHaveLength(
      1,
    );
  });

  it('what was already checked is not requested again', async () => {
    const before = igdb.received.length;
    const checked = await Promise.all(
      Object.values(ids).map(async (id) => (await row(id))?.igdbCheckedAt),
    );
    const summary = await refreshCovers(client, ONLY_THE_TEST);
    // Nothing of the test's: neither requested nor written down again.
    expect(igdb.received.slice(before).filter((r) => isFromTheTest(r.body))).toEqual([]);
    for (const [i, id] of Object.values(ids).entries()) {
      expect((await row(id))?.igdbCheckedAt).toEqual(checked[i]);
    }
    // And since the pass only looks at the test's ones, already checked, not a single request.
    expect(summary).toMatchObject({ checked: 0, ownGames: 0, requests: 0 });
    expect(igdb.received.length).toBe(before);
  });

  it('after four weeks, what was matched is renewed by its id', async () => {
    igdb.setData(data('conueva1'));
    await db
      .update(schema.games)
      .set({ igdbCheckedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.games.id, ids.byDiscord));
    const before = igdb.received.length;
    const summary = await refreshCovers(client, ONLY_THE_TEST);
    expect(summary.checked).toBeGreaterThanOrEqual(1);
    expect(summary.refreshed).toBeGreaterThanOrEqual(1);
    expect(await row(ids.byDiscord)).toMatchObject({ igdbId: 101, igdbCover: 'conueva1' });
    // By its id and nothing else: not by Discord nor by name, nor the test's other ones.
    const fromTheTest = igdb.received.slice(before).filter((r) => isFromTheTest(r.body));
    expect(fromTheTest).toHaveLength(1);
    expect(requestedIds(fromTheTest[0]?.body ?? '')).toContain(101);
    expect(requestedIds(fromTheTest[0]?.body ?? '')).not.toContain(102);
    expect(requestedIds(fromTheTest[0]?.body ?? '')).not.toContain(103);
  });

  it('the compact catalog carries the cover, and only if there is one', async () => {
    const compact = JSON.parse((await compactCatalog()).json.toString()) as {
      games: { id: string; cover?: string }[];
    };
    const find = (id: bigint) => compact.games.find((g) => g.id === id.toString());
    expect(find(ids.byDiscord)?.cover).toBe('conueva1');
    expect(find(ids.doubtful)).toBeDefined();
    expect(find(ids.doubtful)).not.toHaveProperty('cover');
  });
});

describe('custom games', () => {
  async function anonymous(): Promise<string> {
    const signUp = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/anonymous',
      remoteAddress: ip,
      headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
      payload: '{}',
    });
    const header = signUp.headers['set-cookie'];
    const list = Array.isArray(header) ? header : header ? [header] : [];
    return list.map((value) => value.split(';')[0]).join('; ');
  }

  const request = (cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) =>
    app.inject({
      method,
      url,
      remoteAddress: ip,
      headers: {
        origin: env.WEB_ORIGIN,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it("when adding one that isn't in the catalog, it's looked up by name in the background", async () => {
    const cookie = await anonymous();
    const added = await request(cookie, 'POST', '/api/v1/users/@me/games', {
      name: `Raro ${suffix}`,
      executable: `raro-${suffix}.exe`,
    });
    expect(added.statusCode).toBe(201);
    // The response doesn't wait for IGDB.
    expect(added.json<UserGame>().cover ?? null).toBeNull();

    await waitForBackgroundSearches();
    const { games } = (await request(cookie, 'GET', '/api/v1/users/@me/games')).json<{
      games: UserGame[];
    }>();
    expect(games[0]?.cover).toBe('copropio');

    // With another name, the earlier result no longer applies.
    const renamed = await request(
      cookie,
      'PATCH',
      `/api/v1/users/@me/games/${games[0]?.id ?? ''}`,
      {
        name: `Nada que ver ${suffix}`,
      },
    );
    expect(renamed.json<UserGame>().cover ?? null).toBeNull();
    await waitForBackgroundSearches();
  });

  it('a catalog game with another name carries the catalog cover', async () => {
    const cookie = await anonymous();
    const added = await request(cookie, 'POST', '/api/v1/users/@me/games', {
      name: 'Mi Hades',
      executable: `prueba-${suffix}.exe`,
      gameId: ids.byName.toString(),
    });
    expect(added.json<UserGame>()).toMatchObject({
      gameId: ids.byName.toString(),
      cover: 'conombre1',
    });
  });

  it('without IGDB keys nothing is looked up', async () => {
    setIgdbClient(null);
    try {
      const before = igdb.received.length;
      const cookie = await anonymous();
      await request(cookie, 'POST', '/api/v1/users/@me/games', {
        name: `Hades ${suffix}`,
        executable: `otro-${suffix}.exe`,
      });
      await waitForBackgroundSearches();
      expect(igdb.received.length).toBe(before);
    } finally {
      setIgdbClient(client);
    }
  });
});
