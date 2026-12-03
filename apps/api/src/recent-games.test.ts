import { recordRecentGame, deleteExpiredRecentGames, createDatabase, eq, schema } from '@klang/db';
import {
  RECENT_GAMES_DAYS,
  RECENT_GAMES_SHOWN,
  RECENT_GAMES_STORED,
  generate,
  recentGamesSchema,
  type RecentGames,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { valkey } from './valkey.js';

/**
 * What someone has played (docs/02, `user_recent_games`), against the real API: who sees
 * it, the privacy setting, deleting the history, the row cap and the expiry.
 * Rows are seeded with the same thing the gateway uses (`recordRecentGame`); when a
 * session counts is tested in apps/gateway/src/recent-games.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const DAY = 24 * 60 * 60 * 1000;

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

function as(user: User) {
  return async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

async function becomeFriends(a: User, b: User): Promise<void> {
  expect(
    (await as(b)('POST', '/api/v1/users/@me/relationships', { username: a.username })).status,
  ).toBe(200);
  expect(
    (await as(a)('PUT', `/api/v1/users/@me/relationships/${b.id}`, { type: 'friend' })).status,
  ).toBe(204);
}

async function recentGames(viewer: User, of: User): Promise<RecentGames> {
  const response = await as(viewer)('GET', `/api/v1/users/${of.id}/recent-games`);
  expect(response.status).toBe(200);
  return recentGamesSchema.parse(response.body);
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

/** Records a game of one's own that ended `agoMs` ago. */
function played(user: User, name: string, agoMs: number, cover: string | null = null) {
  return recordRecentGame(db, {
    userId: BigInt(user.id),
    gameId: null,
    name,
    cover,
    endedAt: new Date(Date.now() - agoMs),
  });
}

const catalogGame = generate();

afterAll(async () => {
  await db.delete(schema.games).where(eq(schema.games.id, catalogGame));
  await sql.end();
});

describe('what they have played', () => {
  let ana: User;
  let luis: User;
  let stranger: User;

  beforeAll(async () => {
    ana = await createUser();
    luis = await createUser();
    stranger = await createUser();
    await becomeFriends(ana, luis);
    await db.insert(schema.games).values({
      id: catalogGame,
      name: 'Del catálogo',
      executables: [{ name: 'catalogo-de-prueba.exe', os: 'win32' }],
      igdbCover: 'co1abc',
    });
  }, 60_000);

  it('oneself and whoever can see their profile see it, newest to oldest and without durations', async () => {
    expect(await played(ana, 'Viejo', 2 * DAY, 'co9zzz')).toBe(true);
    expect(await played(ana, 'Nuevo', 60 * 60 * 1000)).toBe(true);
    await recordRecentGame(db, {
      userId: BigInt(ana.id),
      gameId: catalogGame.toString(),
      name: 'Mi nombre para él',
      // The presence's cover doesn't count for catalog games: the one from `games` shows.
      cover: 'coviejo',
      endedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });

    for (const viewer of [ana, luis]) {
      const { games } = await recentGames(viewer, ana);
      expect(games.map((game) => game.name)).toEqual(['Nuevo', 'Mi nombre para él', 'Viejo']);
      expect(games[1]).toMatchObject({ gameId: catalogGame.toString(), cover: 'co1abc' });
      expect(games[2]?.cover).toBe('co9zzz');
      for (const game of games) {
        expect(Object.keys(game).sort()).toEqual(['cover', 'gameId', 'lastPlayedAt', 'name']);
      }
    }
  });

  it('playing the same again does not duplicate: it bumps the time, and never moves it back', async () => {
    await played(ana, 'Viejo', 10 * 1000);
    await played(ana, 'Viejo', 5 * DAY);
    const { games } = await recentGames(ana, ana);
    expect(games.filter((game) => game.name === 'Viejo')).toHaveLength(1);
    expect(games[0]?.name).toBe('Viejo');
  });

  it('to someone who has nothing to do with you, 404', async () => {
    const response = await as(stranger)('GET', `/api/v1/users/${ana.id}/recent-games`);
    expect(response.status).toBe(404);
  });

  it('if they blocked you, empty (without saying so)', async () => {
    // A DM between the two: after the block there is still something to see (as with mutuals).
    expect(
      (await as(luis)('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).status,
    ).toBeLessThan(300);
    expect(
      (await as(ana)('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'blocked' }))
        .status,
    ).toBe(204);
    expect((await recentGames(luis, ana)).games).toEqual([]);
    // Whoever blocks still sees the other's, like their profile.
    await played(luis, 'De Luis', 1000);
    expect((await recentGames(ana, luis)).games.map((game) => game.name)).toEqual(['De Luis']);
  });

  it('with "Show what you’ve played" off it is neither stored nor shown, not even to oneself', async () => {
    const eva = await createUser();
    await played(eva, 'Antes', 1000);
    expect(
      (await as(eva)('PATCH', '/api/v1/users/@me/settings', { showRecentGames: false })).body,
    ).toMatchObject({ showRecentGames: false });
    expect(await played(eva, 'Después', 500)).toBe(false);
    expect((await recentGames(eva, eva)).games).toEqual([]);

    // Turned on again, what was there comes back; what happened meanwhile wasn't stored.
    await as(eva)('PATCH', '/api/v1/users/@me/settings', { showRecentGames: true });
    expect((await recentGames(eva, eva)).games.map((game) => game.name)).toEqual(['Antes']);

    // And with "Show what you’re playing" off, it isn't stored either.
    await as(eva)('PATCH', '/api/v1/users/@me/settings', { showActivity: false });
    expect(await played(eva, 'Sin mostrar', 100)).toBe(false);
  });

  it('the setting is validated on the server', async () => {
    const response = await as(ana)('PATCH', '/api/v1/users/@me/settings', {
      showRecentGames: 'sí',
    });
    expect(response.status).toBe(400);
  });

  it('it goes into the data export (GDPR): what and when, without durations', async () => {
    const response = await fetch(`${API}/api/v1/users/@me/export`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as { recentGames: Record<string, unknown>[] };
    expect(data.recentGames.map((game) => game['name'])).toContain('Nuevo');
    expect(Object.keys(data.recentGames[0] ?? {}).sort()).toEqual([
      'fromCatalog',
      'lastPlayedAt',
      'name',
    ]);
  });

  it('"Clear my game history" deletes everything', async () => {
    const pepa = await createUser();
    await played(pepa, 'Uno', 1000);
    await played(pepa, 'Dos', 2000);
    // Her other sessions find out at once (USER_RECENT_GAMES_DELETE), and only hers.
    const listener = valkey.duplicate();
    const events: { event: string; data: unknown }[] = [];
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown });
    });
    await listener.subscribe(`user:${pepa.id}`);
    try {
      expect((await as(pepa)('DELETE', '/api/v1/users/@me/recent-games')).status).toBe(204);
      const deadline = Date.now() + 3000;
      while (!events.some((e) => e.event === 'USER_RECENT_GAMES_DELETE') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(events.find((e) => e.event === 'USER_RECENT_GAMES_DELETE')?.data).toEqual({});
    } finally {
      await listener.quit();
    }
    expect((await recentGames(pepa, pepa)).games).toEqual([]);
    const rows = await db
      .select()
      .from(schema.userRecentGames)
      .where(eq(schema.userRecentGames.userId, BigInt(pepa.id)))
      .limit(5);
    expect(rows).toEqual([]);
  });

  it(`at most ${String(RECENT_GAMES_STORED)} are stored and ${String(RECENT_GAMES_SHOWN)} are shown`, async () => {
    const leo = await createUser();
    const total = RECENT_GAMES_STORED + 5;
    // 0 is the most recent.
    for (let i = total - 1; i >= 0; i--) await played(leo, `Juego ${String(i)}`, i * 60_000);

    const rows = await db
      .select({ name: schema.userRecentGames.name })
      .from(schema.userRecentGames)
      .where(eq(schema.userRecentGames.userId, BigInt(leo.id)))
      .limit(100);
    expect(rows).toHaveLength(RECENT_GAMES_STORED);
    expect(rows.map((f) => f.name)).not.toContain(`Juego ${String(total - 1)}`);

    const { games } = await recentGames(leo, leo);
    expect(games.map((game) => game.name)).toEqual(
      Array.from({ length: RECENT_GAMES_SHOWN }, (_, i) => `Juego ${String(i)}`),
    );
  });

  it(`what is older than ${String(RECENT_GAMES_DAYS)} days is neither shown nor kept`, async () => {
    const teo = await createUser();
    await db.insert(schema.userRecentGames).values({
      id: generate(),
      userId: BigInt(teo.id),
      gameId: null,
      name: 'Caducado',
      cover: null,
      lastPlayedAt: new Date(Date.now() - (RECENT_GAMES_DAYS + 1) * DAY),
    });
    await played(teo, 'Reciente', 1000);
    expect((await recentGames(teo, teo)).games.map((game) => game.name)).toEqual(['Reciente']);

    // The upsert has already removed it when recording the new one; the sweep, that of
    // whoever doesn't come back.
    const remaining = await db
      .select({ name: schema.userRecentGames.name })
      .from(schema.userRecentGames)
      .where(eq(schema.userRecentGames.userId, BigInt(teo.id)))
      .limit(5);
    expect(remaining.map((f) => f.name)).toEqual(['Reciente']);

    await db.insert(schema.userRecentGames).values({
      id: generate(),
      userId: BigInt(teo.id),
      gameId: null,
      name: 'Caducado otra vez',
      cover: null,
      lastPlayedAt: new Date(Date.now() - (RECENT_GAMES_DAYS + 1) * DAY),
    });
    expect(await deleteExpiredRecentGames(db)).toBeGreaterThanOrEqual(1);
    const after = await db
      .select({ name: schema.userRecentGames.name })
      .from(schema.userRecentGames)
      .where(eq(schema.userRecentGames.userId, BigInt(teo.id)))
      .limit(5);
    expect(after.map((f) => f.name)).toEqual(['Reciente']);
  });
});
