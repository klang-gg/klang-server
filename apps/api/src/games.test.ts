import { gunzipSync } from 'node:zlib';

import { eq, schema } from '@klang/db';
import { ErrorCode, USER_GAMES_LIMIT, generate, type UserGame } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Games against the real API (`inject`) and Postgres: the compact catalog with its ETag, and
 * each account's games (add, rename, remove, the limit, that they belong to each person) with
 * their notice through the gateway.
 *
 * Needs the infrastructure up, like account.test.ts.
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.7`;
/** A catalog game inserted by the test, so as not to depend on Discord's list. */
const fromCatalog = generate();
const testExecutable = `klang-prueba-${Date.now().toString(36)}.exe`;

interface Person {
  cookie: string;
  id: bigint;
}

function request(
  person: Person | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(person ? { cookie: person.cookie } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function anonymous(): Promise<Person> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signUp.statusCode).toBe(200);
  const header = signUp.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await request({ cookie, id: 0n }, 'GET', '/api/v1/users/@me');
  return { cookie, id: BigInt(me.json<{ id: string }>().id) };
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
  await db.insert(schema.games).values({
    id: fromCatalog,
    discordId: null,
    name: 'Juego de prueba',
    executables: [{ name: `prueba/${testExecutable}`, os: 'win32' }],
  });
});

afterAll(async () => {
  await db.delete(schema.games).where(eq(schema.games.id, fromCatalog));
  await app.close();
});

describe('GET /games/detectable', () => {
  it('the compact catalog, with ETag, compressed if asked, and 304 if it has not changed', async () => {
    const person = await anonymous();
    const first = await request(person, 'GET', '/api/v1/games/detectable', undefined, {
      'accept-encoding': 'gzip',
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-encoding']).toBe('gzip');
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^".+"$/);

    const catalog = JSON.parse(gunzipSync(first.rawPayload).toString('utf8')) as {
      games: { id: string; name: string; executables: { name: string; os: string }[] }[];
    };
    // Only what's needed to detect. (It may come from a cache from a while ago, without
    // this test's one: what matters here is the shape.)
    // And the cover, only on those that have it (docs/02, game covers).
    for (const game of catalog.games.slice(0, 50)) {
      expect(
        Object.keys(game)
          .filter((key) => key !== 'cover')
          .sort(),
      ).toEqual(['executables', 'id', 'name']);
    }

    const again = await request(person, 'GET', '/api/v1/games/detectable', undefined, {
      'if-none-match': etag,
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
  });

  it('without a session, nothing', async () => {
    expect((await request(null, 'GET', '/api/v1/games/detectable')).statusCode).toBe(401);
  });
});

describe('your games', () => {
  it('add, rename and remove, and each change reaches your sessions', async () => {
    const ana = await anonymous();
    const notices: string[] = [];
    const subscriber = valkey.duplicate();
    await subscriber.subscribe(`user:${ana.id.toString()}`);
    subscriber.on('message', (_channel: string, message: string) => {
      notices.push((JSON.parse(message) as { event: string }).event);
    });

    const added = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Mi juego',
      executable: 'MiJuego.EXE',
    });
    expect(added.statusCode).toBe(201);
    const game = added.json<UserGame>();
    expect(game).toMatchObject({ name: 'Mi juego', executable: 'mijuego.exe', gameId: null });

    // The same executable again doesn't duplicate: it changes the name.
    const again = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Mi juego favorito',
      executable: 'mijuego.exe',
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<UserGame>().id).toBe(game.id);

    // Giving another name to a catalog one.
    const renamed = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Prueba',
      executable: testExecutable,
      gameId: fromCatalog.toString(),
    });
    expect(renamed.json<UserGame>().gameId).toBe(fromCatalog.toString());
    // A catalog one that doesn't exist is saved as your own.
    const madeUp = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Otro',
      executable: 'otro.exe',
      gameId: generate().toString(),
    });
    expect(madeUp.json<UserGame>().gameId).toBeNull();

    const change = await request(ana, 'PATCH', `/api/v1/users/@me/games/${game.id}`, {
      name: 'Al fin',
    });
    expect(change.json<UserGame>().name).toBe('Al fin');

    const list = await request(ana, 'GET', '/api/v1/users/@me/games');
    expect(list.json<{ games: UserGame[] }>().games.map((j) => j.name)).toEqual([
      'Al fin',
      'Prueba',
      'Otro',
    ]);

    expect((await request(ana, 'DELETE', `/api/v1/users/@me/games/${game.id}`)).statusCode).toBe(
      204,
    );
    expect(
      (await request(ana, 'GET', '/api/v1/users/@me/games')).json<{ games: UserGame[] }>().games,
    ).toHaveLength(2);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(notices.filter((e) => e === 'USER_GAMES_UPDATE')).toHaveLength(6);
    await subscriber.quit();
  });

  it('someone else’s are not touched, and malformed input is 400', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const anas = (
      await request(ana, 'POST', '/api/v1/users/@me/games', {
        name: 'Suyo',
        executable: 'suyo.exe',
      })
    ).json<UserGame>();

    const foreign = await request(luis, 'PATCH', `/api/v1/users/@me/games/${anas.id}`, {
      name: 'Mío',
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json<{ code: number }>().code).toBe(ErrorCode.UNKNOWN_GAME);
    expect((await request(luis, 'DELETE', `/api/v1/users/@me/games/${anas.id}`)).statusCode).toBe(
      404,
    );

    for (const bad of [
      { name: '', executable: 'x.exe' },
      { name: 'x', executable: 'c:\\juegos\\x.exe' },
      { name: 'x'.repeat(65), executable: 'x.exe' },
    ]) {
      expect((await request(ana, 'POST', '/api/v1/users/@me/games', bad)).statusCode).toBe(400);
    }
  });

  it(`${String(USER_GAMES_LIMIT)} per person at most`, async () => {
    const ana = await anonymous();
    await db.insert(schema.userGames).values(
      Array.from({ length: USER_GAMES_LIMIT }, (_, i) => ({
        id: generate(),
        userId: ana.id,
        name: `Juego ${String(i)}`,
        executable: `juego-${String(i)}.exe`,
      })),
    );
    const another = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Uno más',
      executable: 'uno-mas.exe',
    });
    expect(another.statusCode).toBe(400);
    expect(another.json<{ code: number }>().code).toBe(ErrorCode.GAME_LIMIT_REACHED);
    // Renaming one that's already there is allowed.
    const rename = await request(ana, 'POST', '/api/v1/users/@me/games', {
      name: 'Otro nombre',
      executable: 'juego-0.exe',
    });
    expect(rename.statusCode).toBe(200);
    await db.delete(schema.userGames).where(eq(schema.userGames.userId, ana.id));
  });
});

describe('the "Show what you’re playing" setting', () => {
  it('is saved and notifies your sessions with the whole settings', async () => {
    const ana = await anonymous();
    const notices: { event: string; data: { showActivity?: boolean } }[] = [];
    const subscriber = valkey.duplicate();
    await subscriber.subscribe(`user:${ana.id.toString()}`);
    subscriber.on('message', (_channel: string, message: string) => {
      notices.push(JSON.parse(message) as (typeof notices)[number]);
    });

    const before = await request(ana, 'GET', '/api/v1/users/@me/settings');
    expect(before.json<{ showActivity: boolean }>().showActivity).toBe(true);

    const change = await request(ana, 'PATCH', '/api/v1/users/@me/settings', {
      showActivity: false,
    });
    expect(change.json<{ showActivity: boolean }>().showActivity).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(notices.map((notice) => notice.event)).toEqual(['USER_SETTINGS_UPDATE']);
    expect(notices[0]?.data).toMatchObject({ userId: ana.id.toString(), showActivity: false });
    await subscriber.quit();
  });
});
