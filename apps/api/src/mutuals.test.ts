import { createDatabase, eq, inArray, or, schema } from '@klang/db';
import { generate } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * What two people have in common (`GET /users/:id/mutuals`) and "Friends since", against the
 * real API (the one in the `.env`, like servers.test.ts). What matters is what gets shown:
 * nothing to a stranger, nor the friends of someone who has blocked you, and at most 100 of
 * each.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

interface Mutuals {
  readonly mutualGuilds: { id: string; name: string }[];
  readonly mutualFriends: { id: string }[];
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

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<User> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `c${suffix}`,
      displayName: 'Comunes',
      email: `c${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return { ...user, username: `c${suffix}` };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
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
    (await actingAs(b)('POST', '/api/v1/users/@me/relationships', { username: a.username })).status,
  ).toBe(200);
  expect(
    (await actingAs(a)('PUT', `/api/v1/users/@me/relationships/${b.id}`, { type: 'friend' }))
      .status,
  ).toBe(204);
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

/** The ones inserted by hand into the database for the cap test. */
const filler: bigint[] = [];

afterAll(async () => {
  if (filler.length > 0) {
    await db
      .delete(schema.relationships)
      .where(
        or(
          inArray(schema.relationships.userId, filler),
          inArray(schema.relationships.targetId, filler),
        ),
      );
    await db.delete(schema.users).where(inArray(schema.users.id, filler));
  }
  await sql.end();
});

describe('in common', () => {
  let ana: User;
  let luis: User;
  let marta: User;
  let serverId: string;

  beforeAll(async () => {
    ana = await register(await createUser());
    luis = await createUser();
    marta = await createUser();
    await becomeFriends(ana, marta);
    await becomeFriends(luis, marta);

    const created = (await actingAs(ana)('POST', '/api/v1/guilds', { name: 'Taller' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    serverId = created.id;
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const invite = (await actingAs(ana)('POST', `/api/v1/channels/${general}/invites`, {}))
      .body as { code: string };
    expect((await actingAs(luis)('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  it('servers and friends in common, both ways', async () => {
    const luisView = (await actingAs(luis)('GET', `/api/v1/users/${ana.id}/mutuals`))
      .body as Mutuals;
    expect(luisView.mutualGuilds.map((g) => g.id)).toEqual([serverId]);
    expect(luisView.mutualFriends.map((u) => u.id)).toEqual([marta.id]);

    const anaView = (await actingAs(ana)('GET', `/api/v1/users/${luis.id}/mutuals`))
      .body as Mutuals;
    expect(anaView.mutualGuilds.map((g) => g.id)).toEqual([serverId]);
    expect(anaView.mutualFriends.map((u) => u.id)).toEqual([marta.id]);

    // With yourself there is nothing in common to show.
    const self = (await actingAs(ana)('GET', `/api/v1/users/${ana.id}/mutuals`)).body as Mutuals;
    expect(self).toEqual({ mutualGuilds: [], mutualFriends: [] });
  }, 30_000);

  it('with "Show mutual servers and friends" off, nobody gets them; on again, they do (R5)', async () => {
    const hide = (show: boolean) =>
      actingAs(ana)('PATCH', '/api/v1/users/@me/settings', { showMutuals: show });
    expect((await hide(false)).status).toBe(200);
    const luisView = (await actingAs(luis)('GET', `/api/v1/users/${ana.id}/mutuals`))
      .body as Mutuals;
    expect(luisView).toEqual({ mutualGuilds: [], mutualFriends: [] });
    // Hers are hers: what Ana sees of Luis doesn't depend on her setting but on his.
    const anaView = (await actingAs(ana)('GET', `/api/v1/users/${luis.id}/mutuals`))
      .body as Mutuals;
    expect(anaView.mutualGuilds.map((g) => g.id)).toEqual([serverId]);
    // Still 404 for a stranger: the setting says nothing to whoever has nothing to do with her.
    const stranger = await createUser();
    expect((await actingAs(stranger)('GET', `/api/v1/users/${ana.id}/mutuals`)).status).toBe(404);

    expect((await hide(true)).status).toBe(200);
    const again = (await actingAs(luis)('GET', `/api/v1/users/${ana.id}/mutuals`)).body as Mutuals;
    expect(again.mutualGuilds.map((g) => g.id)).toEqual([serverId]);
    expect(again.mutualFriends.map((u) => u.id)).toEqual([marta.id]);
  }, 30_000);

  it('to someone who has nothing to do with you, 404', async () => {
    const stranger = await createUser();
    expect((await actingAs(stranger)('GET', `/api/v1/users/${ana.id}/mutuals`)).status).toBe(404);
    expect((await actingAs(ana)('GET', '/api/v1/users/no-es-un-id/mutuals')).status).toBe(400);
  }, 30_000);

  it('if they have blocked you, their friends don’t show up (servers do)', async () => {
    const pedro = await createUser();
    await becomeFriends(pedro, marta);
    await becomeFriends(pedro, ana);
    const anaView = (await actingAs(ana)('GET', `/api/v1/users/${pedro.id}/mutuals`))
      .body as Mutuals;
    expect(anaView.mutualFriends.map((u) => u.id)).toEqual([marta.id]);

    // Pedro blocks Ana: there's no friendship anymore, but there is still a relationship
    // (his) and Ana has no business seeing who he knows.
    expect(
      (
        await actingAs(pedro)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
          type: 'blocked',
        })
      ).status,
    ).toBe(204);
    // Ana no longer has a row with Pedro nor shares anything: 404, like a stranger.
    expect((await actingAs(ana)('GET', `/api/v1/users/${pedro.id}/mutuals`)).status).toBe(404);

    // Luis shares a server with Ana; if Ana blocks Luis, Luis still sees the server
    // (he already sees she's in it), but not her friends.
    expect(
      (
        await actingAs(ana)('PUT', `/api/v1/users/@me/relationships/${luis.id}`, {
          type: 'blocked',
        })
      ).status,
    ).toBe(204);
    const luisView = (await actingAs(luis)('GET', `/api/v1/users/${ana.id}/mutuals`))
      .body as Mutuals;
    expect(luisView.mutualGuilds.map((g) => g.id)).toEqual([serverId]);
    expect(luisView.mutualFriends).toEqual([]);
    // Whoever blocks does see what they have in common with whoever they blocked.
    const anaView2 = (await actingAs(ana)('GET', `/api/v1/users/${luis.id}/mutuals`))
      .body as Mutuals;
    expect(anaView2.mutualFriends.map((u) => u.id)).toEqual([marta.id]);

    expect(
      (await actingAs(ana)('DELETE', `/api/v1/users/@me/relationships/${luis.id}`)).status,
    ).toBe(204);
  }, 30_000);

  it('at most 100 friends in common', async () => {
    const sara = await createUser();
    const tomas = await createUser();
    await becomeFriends(sara, tomas);
    // 101 friends of both, inserted by hand: through the API it would be 202 requests.
    const rows = Array.from({ length: 101 }, (_, i) => {
      const id = generate();
      filler.push(id);
      return {
        id,
        username: `relleno${id.toString()}`,
        displayName: `Relleno ${String(i).padStart(3, '0')}`,
        email: `relleno${id.toString()}@ejemplo.invalid`,
      };
    });
    await db.insert(schema.users).values(rows);
    await db.insert(schema.relationships).values(
      rows.flatMap((row) =>
        [sara.id, tomas.id].flatMap((other) => [
          { userId: BigInt(other), targetId: row.id, type: 'friend' as const },
          { userId: row.id, targetId: BigInt(other), type: 'friend' as const },
        ]),
      ),
    );

    const common = (await actingAs(sara)('GET', `/api/v1/users/${tomas.id}/mutuals`))
      .body as Mutuals;
    expect(common.mutualFriends).toHaveLength(100);
    expect(common.mutualGuilds).toEqual([]);
  }, 60_000);
});

describe('friends since', () => {
  it('on accepting, the friendship carries the acceptance date, in both rows', async () => {
    const eva = await createUser();
    const juan = await createUser();
    await actingAs(juan)('POST', '/api/v1/users/@me/relationships', { username: eva.username });
    // The request, from a day ago: the friendship can't keep that date.
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    await db
      .update(schema.relationships)
      .set({ createdAt: yesterday })
      .where(
        or(
          eq(schema.relationships.userId, BigInt(eva.id)),
          eq(schema.relationships.userId, BigInt(juan.id)),
        ),
      );

    const before = Date.now();
    await actingAs(eva)('PUT', `/api/v1/users/@me/relationships/${juan.id}`, { type: 'friend' });

    for (const [who, other] of [
      [eva, juan],
      [juan, eva],
    ] as const) {
      const list = (await actingAs(who)('GET', '/api/v1/users/@me/relationships')).body as {
        user: { id: string };
        type: string;
        createdAt: string;
      }[];
      const friendship = list.find((r) => r.user.id === other.id);
      expect(friendship?.type).toBe('friend');
      expect(new Date(friendship?.createdAt ?? 0).getTime()).toBeGreaterThanOrEqual(before - 1_000);
    }
  }, 30_000);
});
