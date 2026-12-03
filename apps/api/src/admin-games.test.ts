import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { and, eq, inArray, isNotNull, schema } from '@klang/db';
import {
  ErrorCode,
  generate,
  type AdminGameCounts,
  type AdminGameDetail,
  type AdminGameRow,
  type AdminPage,
  type IgdbCandidate,
  type GameTasksState,
  type GameTask,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { CURRENT_TASK, TASK_LOCK, narrowTasks, readTaskStatus } from './game-jobs.js';
import { COVERS_CHANNEL, compactCatalog, importCatalog, refreshCovers } from './games.js';
import { TOKEN_KEY, createIgdbClient } from './igdb/client.js';
import { startFakeIgdb, type FakeData, type FakeIgdb } from './igdb/fake.js';
import { prefixedStore, valkeyStore, setIgdbClient } from './igdb/index.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * The games catalogue in the admin panel against the real API (`inject`), Postgres, Valkey
 * and a fake IGDB: who can, that what staff pins isn't overwritten by the sweep (neither the
 * Discord list nor the covers), that the desktop app and the gateway find out, that only one
 * task runs at a time and how one that ends badly or gets cut off looks.
 *
 * Needs the infrastructure up, like games.test.ts.
 */
const suffix = Date.now().toString(36);
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.11`;
const discordId = BigInt(`8${String(Date.now()).padStart(17, '0')}`);
const ids = { fromDiscord: generate(), hidden: generate(), removed: generate() };
const created: bigint[] = [];

let app: FastifyInstance;
let igdb: FakeIgdb;
let slow: FakeIgdb;

interface Person {
  readonly cookie: string;
  readonly id: bigint;
}

function request(
  person: Person | null,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.ADMIN_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(person ? { cookie: person.cookie } : {}),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function account(role?: 'admin' | 'moderator'): Promise<Person> {
  const signup = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signup.statusCode).toBe(200);
  const header = signup.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await app.inject({
    method: 'GET',
    url: '/api/v1/users/@me',
    remoteAddress: ip,
    headers: { cookie },
  });
  const id = BigInt(me.json<{ id: string }>().id);
  if (role) {
    // The role and 2FA, in the database: the real flow is tested by the admin panel e2e.
    await db.insert(schema.staffMembers).values({ userId: id, role });
    await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
    // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
    await db
      .update(schema.sessions)
      .set({ twoFactorVerifiedAt: new Date() })
      .where(eq(schema.sessions.userId, id));
  }
  return { cookie, id };
}

/** Its IGDB keys in Valkey, apart from the development API's (token and rate). */
const IGDB_PREFIX = 'prueba:juegos-del-panel:';

function client(fake: FakeIgdb) {
  return createIgdbClient({
    clientId: 'prueba',
    clientSecret: 'prueba',
    store: prefixedStore(valkeyStore(valkey), IGDB_PREFIX),
    apiUrl: fake.apiUrl,
    tokenUrl: fake.tokenUrl,
    perSecond: 10_000,
  });
}

async function row(id: bigint) {
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, id)).limit(1);
  return game;
}

/** One with no cover and never checked: that way a "missing covers" pass has to request something. */
async function oneWithoutCover(): Promise<void> {
  const id = generate();
  created.push(id);
  await db.insert(schema.games).values({
    id,
    name: `Pendiente ${suffix} ${String(created.length)}`,
    executables: [{ name: `pendiente-${String(id)}.exe`, os: 'win32' }],
  });
}

async function untilDone(admin: Person): Promise<GameTasksState> {
  const deadline = Date.now() + 50_000;
  for (;;) {
    const state = (await request(admin, 'GET', '/api/admin/v1/games/tasks')).json<GameTasksState>();
    if (state.current === null || Date.now() > deadline) return state;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * A "Discord" list served locally: what is already in the database (so importing it doesn't
 * wipe the development catalogue) plus whatever the test says.
 */
async function serveList(extra: unknown[]): Promise<{ url: string; close: () => Promise<void> }> {
  const current = await db
    .select({
      discordId: schema.games.discordId,
      name: schema.games.name,
      aliases: schema.games.aliases,
      executables: schema.games.executables,
      steamAppId: schema.games.steamAppId,
    })
    .from(schema.games)
    .where(and(isNotNull(schema.games.discordId)))
    .limit(50_000);
  const list = [
    ...current
      .filter(
        (g) =>
          g.discordId !== discordId &&
          g.discordId !== discordId + 1n &&
          g.discordId !== discordId + 2n,
      )
      .map((g) => ({
        id: String(g.discordId),
        name: g.name,
        aliases: g.aliases,
        executables: g.executables,
        third_party_skus:
          g.steamAppId === null ? [] : [{ distributor: 'steam', id: String(g.steamAppId) }],
      })),
    ...extra,
  ];
  const body = JSON.stringify(list);
  const server: Server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/detectable`,
    close: () =>
      new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      ),
  };
}

function igdbData(): FakeData {
  return {
    games: [
      { id: 501, name: `Hades P${suffix}`, cover: 'cohadesp', year: 2020, platforms: ['PC'] },
      {
        id: 502,
        name: `Hades P${suffix} II`,
        cover: 'cohadesp2',
        year: 2024,
        platforms: ['PC', 'Mac'],
      },
      { id: 503, name: `Encontrable ${suffix}`, cover: 'coencontrable' },
    ],
  };
}

beforeAll(async () => {
  igdb = await startFakeIgdb(igdbData());
  // One that is slow on every response: that way a task lasts long enough to launch another.
  slow = await startFakeIgdb({ games: [] }, { delay: 150 });
  await valkey.del(IGDB_PREFIX + TOKEN_KEY, TASK_LOCK);
  setIgdbClient(client(igdb));
  // The tasks the test launches, only with its games: not the development database's.
  narrowTasks(() => ({ games: [...Object.values(ids), ...created], ownGames: [] }));
  app = buildServer();
  await app.ready();

  const executables = [{ name: `panel-${suffix}.exe`, os: 'win32' as const }];
  await db.insert(schema.games).values([
    { id: ids.fromDiscord, discordId, name: `Juego de Discord ${suffix}`, executables },
    {
      id: ids.hidden,
      discordId: discordId + 1n,
      name: `Oculto ${suffix}`,
      executables,
    },
    {
      id: ids.removed,
      discordId: discordId + 2n,
      name: `Quitado ${suffix}`,
      executables,
    },
  ]);
});

afterAll(async () => {
  setIgdbClient(undefined);
  narrowTasks(undefined);
  await db
    .delete(schema.games)
    .where(inArray(schema.games.id, [...Object.values(ids), ...created]));
  await valkey.del(IGDB_PREFIX + TOKEN_KEY, TASK_LOCK, CURRENT_TASK);
  await app.close();
  await igdb.close();
  await slow.close();
});

describe('who can', () => {
  it('without a session 401; without a role or as a moderator, 403 on everything', async () => {
    expect((await request(null, 'GET', '/api/admin/v1/games')).statusCode).toBe(401);
    const nobody = await account();
    const moderator = await account('moderator');
    const routes: [method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown][] = [
      ['GET', '/api/admin/v1/games'],
      ['GET', '/api/admin/v1/games/stats'],
      ['GET', `/api/admin/v1/games/${String(ids.fromDiscord)}`],
      ['GET', `/api/admin/v1/games/igdb?q=Hades`],
      ['GET', '/api/admin/v1/games/tasks'],
      ['POST', '/api/admin/v1/games/tasks', { type: 'covers' }],
      ['POST', '/api/admin/v1/games', { name: 'x', executables: [{ name: 'x.exe', os: 'win32' }] }],
      ['PATCH', `/api/admin/v1/games/${String(ids.fromDiscord)}`, { hidden: true }],
      ['PUT', `/api/admin/v1/games/${String(ids.fromDiscord)}/cover`, { igdbId: null }],
    ];
    for (const person of [nobody, moderator]) {
      for (const [method, url, body] of routes) {
        const response = await request(person, method, url, body);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json<{ code: number }>().code).toBe(ErrorCode.NOT_STAFF);
      }
    }
    // Nothing has changed.
    expect(await row(ids.fromDiscord)).toMatchObject({ hiddenAt: null, coverByStaffAt: null });
  });
});

describe('the list and the detail', () => {
  it('searches by name and by executable, filters, paginates by cursor and counts', async () => {
    const admin = await account('admin');
    const byName = await request(
      admin,
      'GET',
      `/api/admin/v1/games?q=${encodeURIComponent(`Discord ${suffix}`)}`,
    );
    expect(byName.json<AdminPage<AdminGameRow>>().items.map((g) => g.id)).toEqual([
      ids.fromDiscord.toString(),
    ]);
    const byExecutable = await request(admin, 'GET', `/api/admin/v1/games?q=panel-${suffix}`);
    expect(byExecutable.json<AdminPage<AdminGameRow>>().items).toHaveLength(3);
    const unchecked = await request(
      admin,
      'GET',
      `/api/admin/v1/games?q=panel-${suffix}&filter=unreviewed`,
    );
    expect(unchecked.json<AdminPage<AdminGameRow>>().items).toHaveLength(3);
    const withCover = await request(
      admin,
      'GET',
      `/api/admin/v1/games?q=panel-${suffix}&filter=with-cover`,
    );
    expect(withCover.json<AdminPage<AdminGameRow>>().items).toHaveLength(0);

    const page = await request(
      admin,
      'GET',
      `/api/admin/v1/games?q=panel-${suffix}&before=${String(ids.removed)}`,
    );
    expect(page.json<AdminPage<AdminGameRow>>().items.map((g) => g.id)).toEqual([
      ids.hidden.toString(),
      ids.fromDiscord.toString(),
    ]);

    const figures = (
      await request(admin, 'GET', '/api/admin/v1/games/stats')
    ).json<AdminGameCounts>();
    expect(figures.total).toBeGreaterThanOrEqual(3);
    expect(figures.withCover + figures.withoutCover + figures.unchecked).toBe(figures.total);
    expect(figures.unchecked).toBeGreaterThanOrEqual(3);

    expect((await request(admin, 'GET', '/api/admin/v1/games?filter=otro')).statusCode).toBe(400);
    expect(
      (await request(admin, 'GET', `/api/admin/v1/games/${String(generate())}`)).statusCode,
    ).toBe(404);
  });

  it('searches IGDB for candidates with their cover, year and platforms', async () => {
    const admin = await account('admin');
    const response = await request(
      admin,
      'GET',
      `/api/admin/v1/games/igdb?q=${encodeURIComponent(`Hades P${suffix}`)}`,
    );
    expect(response.statusCode).toBe(200);
    const candidates = response.json<IgdbCandidate[]>();
    // The exact one first, and then what the search finds.
    expect(candidates[0]).toMatchObject({
      igdbId: 501,
      name: `Hades P${suffix}`,
      cover: 'cohadesp',
      year: 2020,
      platforms: ['PC'],
    });
    expect(candidates.map((c) => c.igdbId)).toEqual([501, 502]);
    expect((await request(admin, 'GET', '/api/admin/v1/games/igdb?q=')).statusCode).toBe(400);
  });
});

describe('what staff pins', () => {
  it('creating, editing, hiding and pinning the cover: goes into the audit log, the desktop app and the gateway find out, and the sweep does not overwrite it', async () => {
    const admin = await account('admin');
    const before = await compactCatalog();

    // Create one that isn't there.
    const createdGame = await request(admin, 'POST', '/api/admin/v1/games', {
      name: `Del equipo ${suffix}`,
      aliases: ['Alias', 'Alias', `Del equipo ${suffix}`],
      executables: [
        { name: 'Bin\\Del-Equipo.EXE', os: 'win32' },
        { name: 'bin/del-equipo.exe', os: 'win32' },
      ],
    });
    expect(createdGame.statusCode).toBe(201);
    const fresh = createdGame.json<AdminGameDetail>();
    created.push(BigInt(fresh.id));
    expect(fresh).toMatchObject({
      discordId: null,
      aliases: ['Alias'],
      executables: [{ name: 'bin/del-equipo.exe', os: 'win32' }],
    });
    expect(fresh.editedByStaffAt).not.toBeNull();
    expect(fresh.log.map((r) => r.action)).toEqual(['game_create']);
    expect(
      (await request(admin, 'POST', '/api/admin/v1/games', { name: 'x', executables: [] }))
        .statusCode,
    ).toBe(400);

    // Edit the Discord one.
    const edited = await request(admin, 'PATCH', `/api/admin/v1/games/${String(ids.fromDiscord)}`, {
      name: `Nombre del equipo ${suffix}`,
      executables: [{ name: `fijado-${suffix}.exe`, os: 'win32' }],
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json<AdminGameDetail>().log[0]).toMatchObject({
      action: 'game_update',
      details: {
        name: { before: `Juego de Discord ${suffix}`, after: `Nombre del equipo ${suffix}` },
      },
    });

    // Hide another: out of the desktop catalogue.
    expect(
      (await request(admin, 'PATCH', `/api/admin/v1/games/${String(ids.hidden)}`, { hidden: true }))
        .statusCode,
    ).toBe(200);

    // The cover, chosen among the candidates: the gateway forgets it.
    const listener = new Valkey(env.VALKEY_URL);
    const notices: string[] = [];
    await listener.subscribe(COVERS_CHANNEL);
    listener.on('message', (_channel: string, message: string) => notices.push(message));
    const cover = await request(
      admin,
      'PUT',
      `/api/admin/v1/games/${String(ids.fromDiscord)}/cover`,
      {
        igdbId: 502,
      },
    );
    expect(cover.statusCode).toBe(200);
    expect(cover.json<AdminGameDetail>()).toMatchObject({ igdbId: 502, cover: 'cohadesp2' });
    await new Promise((r) => setTimeout(r, 100));
    expect(notices).toContain(ids.fromDiscord.toString());
    await listener.quit();
    // An id IGDB doesn't have, no.
    const bad = await request(
      admin,
      'PUT',
      `/api/admin/v1/games/${String(ids.fromDiscord)}/cover`,
      {
        igdbId: 999_999,
      },
    );
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ details: Record<string, string> }>().details).toHaveProperty('igdbId');

    // The desktop app: another ETag, with the new name and without the hidden one.
    const after = await compactCatalog();
    expect(after.etag).not.toBe(before.etag);
    const compact = JSON.parse(after.json.toString()) as {
      games: { id: string; name: string; cover?: string }[];
    };
    expect(compact.games.find((g) => g.id === ids.fromDiscord.toString())).toMatchObject({
      name: `Nombre del equipo ${suffix}`,
      cover: 'cohadesp2',
    });
    expect(compact.games.some((g) => g.id === ids.hidden.toString())).toBe(false);
    expect(compact.games.some((g) => g.id === fresh.id)).toBe(true);

    // The sweep: Discord brings another name for the edited one, and no longer brings the
    // hidden one or the removed one. The edited one keeps its own; the hidden one and the
    // staff one stay; the removed one, which nobody touched, goes.
    const list = await serveList([
      {
        id: String(discordId),
        name: `Lo que dice Discord ${suffix}`,
        executables: [{ name: 'discord-dice.exe', os: 'win32' }],
        third_party_skus: [{ distributor: 'steam', id: '4242' }],
      },
    ]);
    try {
      const imported = await importCatalog({ url: list.url, force: true, minimum: 1 });
      expect(imported.status).toBe('updated');
    } finally {
      await list.close();
    }
    expect(await row(ids.fromDiscord)).toMatchObject({
      name: `Nombre del equipo ${suffix}`,
      executables: [{ name: `fijado-${suffix}.exe`, os: 'win32' }],
      // What isn't edited does come through.
      steamAppId: 4242,
    });
    expect(await row(ids.hidden)).toBeDefined();
    expect(await row(BigInt(fresh.id))).toBeDefined();
    expect(await row(ids.removed)).toBeUndefined();

    // The covers: when its turn comes again (four weeks), the pinned one is renewed by its
    // id; and if IGDB no longer has it, the chosen one stays instead of being matched again.
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await db
      .update(schema.games)
      .set({ igdbCheckedAt: longAgo })
      .where(eq(schema.games.id, ids.fromDiscord));
    await refreshCovers(client(igdb), { onlyThese: { games: [ids.fromDiscord], ownGames: [] } });
    expect(await row(ids.fromDiscord)).toMatchObject({ igdbId: 502, igdbCover: 'cohadesp2' });
    await db
      .update(schema.games)
      .set({ igdbCheckedAt: longAgo })
      .where(eq(schema.games.id, ids.fromDiscord));
    igdb.setData({ games: igdbData().games.filter((g) => g.id !== 502) });
    try {
      await refreshCovers(client(igdb), {
        onlyThese: { games: [ids.fromDiscord], ownGames: [] },
      });
    } finally {
      igdb.setData(igdbData());
    }
    const still = await row(ids.fromDiscord);
    expect(still).toMatchObject({ igdbId: 502, igdbCover: 'cohadesp2' });
    expect(still?.igdbCheckedAt?.getTime()).toBeGreaterThan(longAgo.getTime());

    // Back to Discord's: the next import puts it back.
    const reverted = await request(
      admin,
      'PATCH',
      `/api/admin/v1/games/${String(ids.fromDiscord)}`,
      {
        fromDiscord: true,
      },
    );
    expect(reverted.json<AdminGameDetail>().editedByStaffAt).toBeNull();
    expect(
      (await request(admin, 'PATCH', `/api/admin/v1/games/${fresh.id}`, { fromDiscord: true }))
        .statusCode,
    ).toBe(400);

    // And every change, in the audit log.
    const auditLog = await db
      .select({ action: schema.staffAuditLogs.action })
      .from(schema.staffAuditLogs)
      .where(eq(schema.staffAuditLogs.staffId, admin.id))
      .limit(50);
    expect(auditLog.filter((r) => r.action === 'game_update')).toHaveLength(4);
    expect(auditLog.filter((r) => r.action === 'game_create')).toHaveLength(1);
  });

  it('removing the cover by hand: the pass does not look for it again', async () => {
    const admin = await account('admin');
    const [game] = await db
      .insert(schema.games)
      .values({
        id: generate(),
        name: `Encontrable ${suffix}`,
        executables: [{ name: `encontrable-${suffix}.exe`, os: 'win32' }],
      })
      .returning();
    if (!game) throw new Error('no game');
    created.push(game.id);
    const remove = await request(admin, 'PUT', `/api/admin/v1/games/${String(game.id)}/cover`, {
      igdbId: null,
    });
    expect(remove.statusCode).toBe(200);
    await refreshCovers(client(igdb), {
      missingOnly: true,
      onlyThese: { games: [game.id], ownGames: [] },
    });
    expect(await row(game.id)).toMatchObject({ igdbId: null, igdbCover: null });

    // Back to automatic: the next pass finds it.
    await request(admin, 'PUT', `/api/admin/v1/games/${String(game.id)}/cover`, {
      automatic: true,
    });
    await refreshCovers(client(igdb), {
      missingOnly: true,
      onlyThese: { games: [game.id], ownGames: [] },
    });
    expect(await row(game.id)).toMatchObject({ igdbId: 503, igdbCover: 'coencontrable' });

    // The 0.0.20 panel's body, in Spanish only: no longer translated since 0.0.22 (the 0.0.21
    // panel sends `automatic`).
    const spanish = await request(admin, 'PUT', `/api/admin/v1/games/${String(game.id)}/cover`, {
      automatica: true,
    });
    expect(spanish.statusCode).toBe(400);
  });
});

describe('maintenance tasks', () => {
  it('a 0.0.21 API holding the lock (it takes it by the same name) keeps a task from starting', async () => {
    const admin = await account('admin');
    await valkey.set(TASK_LOCK, 'theirs', 'PX', 5_000);
    try {
      const response = await request(admin, 'POST', '/api/admin/v1/games/tasks', {
        type: 'covers',
      });
      expect(response.statusCode).toBe(409);
      expect(await valkey.get(TASK_LOCK)).toBe('theirs');
    } finally {
      await valkey.del(TASK_LOCK);
    }
  });

  it('two at once: only one runs, and the other gets a 409', { timeout: 60_000 }, async () => {
    const admin = await account('admin');
    await oneWithoutCover();
    setIgdbClient(client(slow));
    try {
      const [one, other] = await Promise.all([
        request(admin, 'POST', '/api/admin/v1/games/tasks', { type: 'covers' }),
        request(admin, 'POST', '/api/admin/v1/games/tasks', { type: 'covers' }),
      ]);
      expect([one.statusCode, other.statusCode].sort()).toEqual([202, 409]);
      const rejected = one.statusCode === 409 ? one : other;
      expect(rejected.json<{ details: Record<string, string> }>().details).toHaveProperty('task');

      // While it runs, it shows as running, with its phase; and another type doesn't get in either.
      const running = (
        await request(admin, 'GET', '/api/admin/v1/games/tasks')
      ).json<GameTasksState>();
      expect(running.current).toMatchObject({ type: 'covers', status: 'running' });
      expect(
        (await request(admin, 'POST', '/api/admin/v1/games/tasks', { type: 'renew' })).statusCode,
      ).toBe(409);

      const finished = await untilDone(admin);
      expect(finished.current).toBeNull();
      expect(finished.last).toMatchObject({ type: 'covers', status: 'done' });
      expect(finished.last).not.toHaveProperty('failures');
      expect(finished.last).not.toHaveProperty('error');
      expect(finished.last?.covers?.checked).toBeGreaterThanOrEqual(0);
      expect(finished.last?.startedBy?.id).toBe(admin.id.toString());
      expect(await valkey.get(TASK_LOCK)).toBeNull();

      const launched = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.staffId, admin.id),
            eq(schema.staffAuditLogs.action, 'game_task_start'),
          ),
        )
        .limit(10);
      expect(launched).toHaveLength(1);
      expect(launched[0]?.details).toMatchObject({ type: 'covers' });
    } finally {
      setIgdbClient(client(igdb));
    }
  });

  it(
    'one that ends badly shows as failed, with the reason; one cut off does not stay running',
    { timeout: 60_000 },
    async () => {
      const admin = await account('admin');
      await oneWithoutCover();
      // An IGDB that isn't there: the task fails when requesting the token.
      const down = await startFakeIgdb({ games: [] });
      await down.close();
      await valkey.del(IGDB_PREFIX + TOKEN_KEY);
      setIgdbClient(client(down));
      try {
        const launched = await request(admin, 'POST', '/api/admin/v1/games/tasks', {
          type: 'covers',
        });
        expect(launched.statusCode).toBe(202);
        const state = await untilDone(admin);
        expect(state.last).toMatchObject({ status: 'failed', type: 'covers' });
        // As values, for the panel to say in its language (no Spanish `error` since 0.0.22).
        expect(state.last).not.toHaveProperty('error');
        expect(state.last?.failures).toHaveLength(1);
        expect(state.last?.failures?.[0]).toMatchObject({
          step: 'covers',
          reason: 'unreachable',
          detail: null,
        });
        expect(state.last?.finishedAt).not.toBeNull();
      } finally {
        setIgdbClient(client(igdb));
      }

      // A "running" one whose lock no longer exists (the API stopped): it's treated as cut off.
      const task: GameTask = {
        id: generate().toString(),
        type: 'renew',
        status: 'running',
        phase: 'covers',
        done: 10,
        total: 100,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        startedBy: null,
        catalog: null,
        covers: null,
      };
      await valkey.set(CURRENT_TASK, JSON.stringify(task));
      const seen = (
        await request(admin, 'GET', '/api/admin/v1/games/tasks')
      ).json<GameTasksState>();
      expect(seen.current).toBeNull();
      expect(seen.last).toMatchObject({
        id: task.id,
        status: 'failed',
        failures: [{ step: null, reason: 'cutOff', detail: null }],
      });
      expect((await readTaskStatus()).current).toBeNull();
    },
  );

  it('the live state: arrives on open and again when a task progresses or ends', async () => {
    const admin = await account('admin');
    const server = buildServer();
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const abort = new AbortController();
    try {
      const response = await fetch(`${address}/api/admin/v1/games/tasks/events`, {
        headers: { cookie: admin.cookie, origin: env.ADMIN_ORIGIN },
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
      expect(response.headers.get('access-control-allow-origin')).toBe(env.ADMIN_ORIGIN);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('no body');
      const decoder = new TextDecoder();
      let readSoFar = '';
      const untilStates = async (n: number): Promise<GameTasksState[]> => {
        for (;;) {
          const states = [...readSoFar.matchAll(/event: state\ndata: (.*)\n\n/g)].map(
            (m) => JSON.parse(m[1] ?? 'null') as GameTasksState,
          );
          if (states.length >= n) return states;
          const { value, done } = (await reader.read()) as {
            value?: Uint8Array;
            done: boolean;
          };
          if (done) return states;
          readSoFar += decoder.decode(value);
        }
      };
      const [first] = await untilStates(1);
      expect(first).toMatchObject({ igdb: true });
      // Only under its English name since 0.0.21 (`estado` up to 0.0.20).
      expect(readSoFar).not.toContain('event: estado');

      await oneWithoutCover();
      const launched = await request(admin, 'POST', '/api/admin/v1/games/tasks', {
        type: 'covers',
      });
      expect(launched.statusCode).toBe(202);
      const id = launched.json<GameTask>().id;
      // Without requesting anything else: the running task arrives and, at the end, finished.
      let states = await untilStates(2);
      while (states.at(-1)?.last?.id !== id) states = await untilStates(states.length + 1);
      expect(states.some((e) => e.current?.id === id)).toBe(true);
      expect(states.at(-1)).toMatchObject({ current: null, last: { id, status: 'done' } });
    } finally {
      abort.abort();
      await server.close();
    }
  });

  it('without IGDB, looking for covers is a 503', async () => {
    const admin = await account('admin');
    setIgdbClient(null);
    try {
      const response = await request(admin, 'POST', '/api/admin/v1/games/tasks', {
        type: 'covers',
      });
      expect(response.statusCode).toBe(503);
      expect(response.json<{ details: Record<string, string> }>().details).toHaveProperty('igdb');
      expect(
        (await request(admin, 'POST', '/api/admin/v1/games/tasks', { type: 'otra' })).statusCode,
      ).toBe(400);
    } finally {
      setIgdbClient(client(igdb));
    }
  });
});
