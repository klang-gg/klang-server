import { createDatabase, eq, resolvePermissions, resolveChannelAccess, schema } from '@klang/db';
import { ErrorCode, Permission, generate } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * The cached permission check (docs/04, cache; docs/01, a message's path),
 * against the real API.
 *
 * 1. **Nothing goes stale.** Removing a permission, a role, access to the server or the
 *    DM (a block) takes effect on the **next** send, edit or reaction, without waiting
 *    for anything to expire.
 * 2. **The result is identical.** The single query (`resolveChannelAccess`) gives the
 *    same as `resolvePermissions`, the usual resolver, across hundreds of random
 *    combinations of roles, overwrites, categories and members.
 *
 * Needs the infrastructure and the API running (the one in `.env`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(registered = false): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `c${suffix}`;
  if (registered) {
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username,
        displayName: 'Probador',
        email: `${username}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    // The limits in docs/01 (5 messages every 5 s per channel, 10 edits every 10 s…):
    // this test brushes against them, and a 429 isn't what's being tested here.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: { ...ORIGIN, cookie: user.cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (response.status === 429 && attempt < 15) {
        await new Promise((done) => setTimeout(done, 1_000));
        continue;
      }
      return {
        status: response.status,
        body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      };
    }
  };
}

interface Server {
  id: string;
  channels: { id: string; name: string; type: string }[];
  roles: { id: string; isEveryone: boolean }[];
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

describe('cached permissions: the next attempt already sees the change', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let server: Server;
  let general: string;
  let everyone: string;

  beforeAll(async () => {
    luis = await createUser();
    asLuis = actingAs(luis);
  }, 30_000);

  beforeEach(async () => {
    ana = await createUser(true);
    asAna = actingAs(ana);
    server = (await asAna('POST', '/api/v1/guilds', { name: 'Con caché' }))
      .body as unknown as Server;
    general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    everyone = server.roles.find((r) => r.isEveryone)?.id ?? '';
    const code = String(
      (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    expect((await asLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);
  }, 30_000);

  const write = async (content = 'hola') =>
    asLuis('POST', `/api/v1/channels/${general}/messages`, { content });
  const overwrite = (target: string, targetType: 'role' | 'member', allow: bigint, deny: bigint) =>
    asAna('PUT', `/api/v1/channels/${general}/permissions/${target}`, {
      targetType,
      allow: allow.toString(),
      deny: deny.toString(),
    });

  it('removing SEND_MESSAGES with an overwrite: the next send gets 403 right away', async () => {
    // Two sends in a row: the second already comes from the cache.
    expect((await write()).status).toBe(201);
    const sent = await write();
    expect(sent.status).toBe(201);
    const message = String(sent.body?.['id']);

    expect((await overwrite(everyone, 'role', 0n, Permission.SEND_MESSAGES)).status).toBe(204);
    const denied = await write();
    expect(denied.status).toBe(403);
    expect(denied.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);

    // Reacting is another permission: still allowed, until it's taken away.
    const reaction = `/api/v1/channels/${general}/messages/${message}/reactions/${encodeURIComponent('👍')}/@me`;
    expect((await asLuis('PUT', reaction)).status).toBe(204);
    expect(
      (await overwrite(everyone, 'role', 0n, Permission.SEND_MESSAGES | Permission.ADD_REACTIONS))
        .status,
    ).toBe(204);
    expect((await asLuis('PUT', reaction)).status).toBe(403);

    // And when it's given back, it comes back right away.
    expect(
      (await asAna('DELETE', `/api/v1/channels/${general}/permissions/${everyone}`)).status,
    ).toBe(204);
    expect((await write()).status).toBe(201);
    expect((await asLuis('PUT', reaction)).status).toBe(204);
  }, 60_000);

  it("removing the role that granted the permission, or changing the role's permissions", async () => {
    // @everyone doesn't write here; the `Habla` role does.
    expect((await overwrite(everyone, 'role', 0n, Permission.SEND_MESSAGES)).status).toBe(204);
    const role = String(
      (
        await asAna('POST', `/api/v1/guilds/${server.id}/roles`, {
          name: 'Habla',
          permissions: '0',
        })
      ).body?.['id'],
    );
    expect((await overwrite(role, 'role', Permission.SEND_MESSAGES, 0n)).status).toBe(204);
    expect((await write()).status).toBe(403);

    const assign = `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role}`;
    expect((await asAna('PUT', assign)).status).toBe(204);
    expect((await write()).status).toBe(201);
    expect((await write()).status).toBe(201);

    expect((await asAna('DELETE', assign)).status).toBe(204);
    expect((await write()).status).toBe(403);

    // With the role assigned again, the permissions **of the role** change (not the
    // channel's): a role with ADMINISTRATOR skips the overwrites; when it's removed, the
    // channel rules again.
    expect((await asAna('PUT', assign)).status).toBe(204);
    expect((await asAna('DELETE', `/api/v1/channels/${general}/permissions/${role}`)).status).toBe(
      204,
    );
    expect((await write()).status).toBe(403);
    expect(
      (
        await asAna('PATCH', `/api/v1/guilds/${server.id}/roles/${role}`, {
          permissions: Permission.ADMINISTRATOR.toString(),
        })
      ).status,
    ).toBe(200);
    expect((await write()).status).toBe(201);
    expect(
      (await asAna('PATCH', `/api/v1/guilds/${server.id}/roles/${role}`, { permissions: '0' }))
        .status,
    ).toBe(200);
    expect((await write()).status).toBe(403);
  }, 60_000);

  it("losing sight of the channel: editing one's own message and reading give 404 right away", async () => {
    const sent = await write('lo mío');
    expect(sent.status).toBe(201);
    const route = `/api/v1/channels/${general}/messages/${String(sent.body?.['id'])}`;
    expect((await asLuis('PATCH', route, { content: 'lo mío, editado' })).status).toBe(200);

    expect((await overwrite(luis.id, 'member', 0n, Permission.VIEW_CHANNEL)).status).toBe(204);
    expect((await asLuis('PATCH', route, { content: 'otra vez' })).status).toBe(404);
    expect((await asLuis('GET', `/api/v1/channels/${general}/messages`)).status).toBe(404);
  }, 60_000);

  it('kicked or banned: out right away', async () => {
    expect((await write()).status).toBe(201);
    expect((await write()).status).toBe(201);
    expect((await asAna('DELETE', `/api/v1/guilds/${server.id}/members/${luis.id}`)).status).toBe(
      204,
    );
    expect((await write()).status).toBe(404);
  }, 60_000);

  it('in a DM, a block shuts the next send with its reason', async () => {
    const marta = await createUser();
    const asMarta = actingAs(marta);
    await asMarta('POST', '/api/v1/users/@me/relationships', { username: luis.username });
    await asLuis('PUT', `/api/v1/users/@me/relationships/${marta.id}`, { type: 'friend' });
    const dm = String(
      (await asMarta('POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] })).body?.[
        'channelId'
      ],
    );
    const toMarta = () => asLuis('POST', `/api/v1/channels/${dm}/messages`, { content: 'hola' });
    expect((await toMarta()).status).toBe(201);
    expect((await toMarta()).status).toBe(201);

    // She is the one who blocks: the notice reaches her, and even so it knocks out Luis's
    // sending in that DM.
    expect(
      (await asMarta('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'blocked' }))
        .status,
    ).toBe(204);
    const closed = await toMarta();
    expect(closed.status).toBe(403);
    expect(closed.body?.['code']).not.toBe(ErrorCode.MISSING_PERMISSIONS);

    // Reading is allowed: a closed DM can be seen, but not written to.
    expect((await asLuis('GET', `/api/v1/channels/${dm}/messages`)).status).toBe(200);
  }, 60_000);
});

// --- The single query gives the same as the usual resolver ---

/** A seeded random number generator: if it fails, it repeats exactly. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BITS = [
  Permission.VIEW_CHANNEL,
  Permission.SEND_MESSAGES,
  Permission.ADD_REACTIONS,
  Permission.MANAGE_MESSAGES,
  Permission.ATTACH_FILES,
  Permission.PIN_MESSAGES,
  Permission.MENTION_EVERYONE,
];

describe('the single query gives the same as resolvePermissions', () => {
  it('across hundreds of random combinations of roles, overwrites and categories', async () => {
    const ana = await createUser(true);
    const luis = await createUser();
    const marta = await createUser();
    const pepe = await createUser();
    const asAna = actingAs(ana);
    const server = (await asAna('POST', '/api/v1/guilds', { name: 'Al azar' }))
      .body as unknown as Server;
    const guildId = BigInt(server.id);
    const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    const everyone = BigInt(server.roles.find((r) => r.isEveryone)?.id ?? '0');
    const code = String(
      (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await actingAs(luis)('POST', `/api/v1/invites/${code}`);
    await actingAs(marta)('POST', `/api/v1/invites/${code}`);

    const createChannel = async (body: object) =>
      BigInt(
        String((await asAna('POST', `/api/v1/guilds/${server.id}/channels`, body)).body?.['id']),
      );
    const category = await createChannel({ type: 'category', name: 'Cat' });
    const channels = [
      BigInt(general),
      category,
      await createChannel({ type: 'text', name: 'dentro', parentId: category.toString() }),
      await createChannel({ type: 'voice', name: 'voz', parentId: category.toString() }),
      await createChannel({ type: 'text', name: 'fuera' }),
    ];

    // The roles are created directly in the database: it's the same table the API writes,
    // and this way the test doesn't eat up each route's limits.
    const roles = [generate(), generate(), generate()];
    await db
      .insert(schema.roles)
      .values(roles.map((id, i) => ({ id, guildId, name: `r${String(i)}`, position: i + 1 })));

    const people = [BigInt(ana.id), BigInt(luis.id), BigInt(marta.id), BigInt(pepe.id)];
    const targets = [everyone, ...roles, BigInt(luis.id), BigInt(marta.id)];
    const next = random(20261012);
    const bits = (probability: number) =>
      BITS.reduce(
        (accumulated, bit) => (next() < probability ? accumulated | bit : accumulated),
        0n,
      );

    let compared = 0;
    for (let round = 0; round < 25; round++) {
      // The roles' permissions (sometimes ADMINISTRATOR), who has which role and the overwrites.
      await db
        .update(schema.roles)
        .set({ permissions: bits(0.5) })
        .where(eq(schema.roles.id, everyone));
      for (const role of roles) {
        const admin = next() < 0.08 ? Permission.ADMINISTRATOR : 0n;
        await db
          .update(schema.roles)
          .set({ permissions: bits(0.3) | admin })
          .where(eq(schema.roles.id, role));
      }
      await db.delete(schema.memberRoles).where(eq(schema.memberRoles.guildId, guildId));
      const assignments = [BigInt(luis.id), BigInt(marta.id)].flatMap((userId) =>
        roles.filter(() => next() < 0.5).map((roleId) => ({ guildId, userId, roleId })),
      );
      if (assignments.length > 0) await db.insert(schema.memberRoles).values(assignments);

      for (const channel of channels) {
        await db
          .delete(schema.channelOverwrites)
          .where(eq(schema.channelOverwrites.channelId, channel));
        const rows = targets
          .filter(() => next() < 0.45)
          .map((targetId) => ({
            channelId: channel,
            targetId,
            targetType:
              roles.includes(targetId) || targetId === everyone
                ? ('role' as const)
                : ('member' as const),
            allow: bits(0.25),
            deny: bits(0.25),
          }));
        if (rows.length > 0) await db.insert(schema.channelOverwrites).values(rows);
      }

      for (const userId of people) {
        for (const channelId of channels) {
          const [fresh, usual] = await Promise.all([
            resolveChannelAccess(db, { channelId, userId }),
            resolvePermissions(db, { userId, guildId, channelId }),
          ]);
          expect(fresh).not.toBeNull();
          expect(fresh?.resolved?.permissions ?? null).toBe(usual?.permissions ?? null);
          expect(fresh?.otherDmMember).toBeNull();
          compared++;
        }
      }
    }
    expect(compared).toBe(25 * people.length * channels.length);

    // A channel that doesn't exist.
    expect(
      await resolveChannelAccess(db, { channelId: generate(), userId: BigInt(ana.id) }),
    ).toBeNull();
  }, 120_000);

  it('in a DM and a group: the fixed table, the block and who the other person is', async () => {
    const ana = await createUser();
    const luis = await createUser();
    const pepe = await createUser();
    await actingAs(ana)('POST', '/api/v1/users/@me/relationships', { username: luis.username });
    await actingAs(luis)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const dm = (
      await actingAs(ana)('POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] })
    ).body as { channelId: string; guildId: string };

    const compare = async (userId: bigint, blocked: boolean) => {
      const fresh = await resolveChannelAccess(db, { channelId: BigInt(dm.channelId), userId });
      const usual = await resolvePermissions(db, {
        userId,
        guildId: BigInt(dm.guildId),
        channelId: BigInt(dm.channelId),
        ...(blocked ? { blocked: true } : {}),
      });
      return { fresh, usual };
    };

    const forAna = await compare(BigInt(ana.id), false);
    expect(forAna.fresh?.resolved?.permissions).toBe(forAna.usual?.permissions);
    expect(forAna.fresh?.otherDmMember).toBe(BigInt(luis.id));
    const forLuis = await compare(BigInt(luis.id), false);
    expect(forLuis.fresh?.otherDmMember).toBe(BigInt(ana.id));

    // Blocked: the same computation with `blocked`.
    const { permissionsWhenBlocked } = await import('@klang/db');
    const blocked = await compare(BigInt(luis.id), true);
    expect(forLuis.fresh?.resolved && permissionsWhenBlocked(forLuis.fresh.resolved)).toBe(
      blocked.usual?.permissions,
    );

    // Whoever isn't inside: no permissions.
    const outsider = await compare(BigInt(pepe.id), false);
    expect(outsider.fresh?.resolved).toBeNull();
    expect(outsider.usual).toBeNull();
  }, 60_000);
});
