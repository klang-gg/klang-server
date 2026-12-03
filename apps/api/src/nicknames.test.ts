import { eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { DEFAULT_EVERYONE_PERMISSIONS, ErrorCode, Permission } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INVALIDATION_CHANNEL } from './access-cache.js';
import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Per-server nicknames (docs/02, nicknames; docs/04) against the real API (the one in the
 * `.env`): yours with `CHANGE_NICKNAME`, removing it, the length and the lines; someone else's
 * with `MANAGE_NICKNAMES` below, at the same level and above; the owner's; that a DM has none;
 * that AutoMod stops it with its keyword rules; and the event and the audit log.
 *
 * Each test creates its own people and its own server: nothing they didn't create is touched.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `ap${suffix}`,
      displayName: 'Apodos',
      email: `ap${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as { id: string };
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as ApiResponse['body'],
    };
  };
}

type Client = ReturnType<typeof actingAs>;

/** What gets published in Valkey: the server's channel and the access-invalidation one. */
async function listen(guildId: string) {
  const listener = valkey.duplicate();
  const received: { channel: string; message: Record<string, unknown> }[] = [];
  listener.on('message', (channel: string, message: string) => {
    received.push({ channel, message: JSON.parse(message) as Record<string, unknown> });
  });
  await listener.subscribe(`guild:${guildId}`, INVALIDATION_CHANNEL);
  return {
    events: () =>
      received
        .filter((r) => r.channel === `guild:${guildId}`)
        .map((r) => r.message as { event: string; data: Record<string, unknown> }),
    invalidations: () =>
      received.filter(
        (r) => r.channel === INVALIDATION_CHANNEL && r.message['guildId'] === guildId,
      ),
    close: () => listener.quit(),
  };
}

async function waitFor<T>(read: () => Promise<T | null | undefined> | T | null | undefined) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function storedNickname(guildId: string, userId: string): Promise<string | null | undefined> {
  const rows = await db
    .select({ guildId: schema.guildMembers.guildId, nickname: schema.guildMembers.nickname })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, BigInt(userId)))
    .limit(50);
  return rows.find((f) => f.guildId.toString() === guildId)?.nickname;
}

interface Setup {
  readonly ana: User;
  readonly asAna: Client;
  readonly guildId: string;
  readonly code: string;
  readonly everyone: string;
  readonly general: string;
}

/** A server of Ana's, with its invite. */
async function setUp(): Promise<Setup> {
  const ana = await createUser();
  const asAna = actingAs(ana);
  const server = (await asAna('POST', '/api/v1/guilds', { name: 'Apodos' })).body as {
    id: string;
    channels: { id: string; type: string }[];
    roles: { id: string; isEveryone: boolean }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const code = String(
    (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
  );
  const everyone = server.roles.find((r) => r.isEveryone)?.id ?? '';
  return { ana, asAna, guildId: server.id, code, everyone, general };
}

async function join(m: Setup): Promise<{ user: User; client: Client }> {
  const user = await createUser();
  const client = actingAs(user);
  expect((await client('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
  return { user, client };
}

async function createRole(m: Setup, name: string, permissions: bigint): Promise<string> {
  const role = await m.asAna('POST', `/api/v1/guilds/${m.guildId}/roles`, {
    name,
    permissions: permissions.toString(),
  });
  expect(role.status).toBe(201);
  return String(role.body?.['id']);
}

async function giveRole(m: Setup, userId: string, roleId: string): Promise<void> {
  const given = await m.asAna(
    'PUT',
    `/api/v1/guilds/${m.guildId}/members/${userId}/roles/${roleId}`,
  );
  expect(given.status).toBe(204);
}

describe('your nickname', () => {
  let m: Setup;
  let luis: { user: User; client: Client };
  const setMine = (client: Client, nick: unknown) =>
    client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, { nick });

  beforeAll(async () => {
    m = await setUp();
    luis = await join(m);
  }, 30_000);

  it('with CHANGE_NICKNAME (on by default) you set it, trimmed, and your member comes back', async () => {
    const set = await setMine(luis.client, '  El Luis  ');
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      guildId: m.guildId,
      nickname: 'El Luis',
      user: { id: luis.user.id },
    });
    expect(await storedNickname(m.guildId, luis.user.id)).toBe('El Luis');

    // The member list carries it, and so does the server view (`me.nickname`).
    const view = await luis.client('GET', `/api/v1/guilds/${m.guildId}`);
    expect((view.body?.['me'] as { nickname: string | null }).nickname).toBe('El Luis');
  });

  it('null or empty removes it', async () => {
    expect((await setMine(luis.client, 'Algo')).status).toBe(200);
    const removed = await setMine(luis.client, null);
    expect(removed.status).toBe(200);
    expect(removed.body?.['nickname']).toBeNull();
    expect(await storedNickname(m.guildId, luis.user.id)).toBeNull();

    expect((await setMine(luis.client, 'Otra vez')).status).toBe(200);
    expect((await setMine(luis.client, '   ')).body?.['nickname']).toBeNull();
    expect(await storedNickname(m.guildId, luis.user.id)).toBeNull();
  });

  it('32 at most, on one line and with no control characters', async () => {
    expect((await setMine(luis.client, 'a'.repeat(32))).status).toBe(200);
    for (const bad of ['a'.repeat(33), 'Dos\nlíneas', 'Con\ttab', 'Con\u0007campana', '​']) {
      const rejected = await setMine(luis.client, bad);
      expect(rejected.status).toBe(400);
      expect(rejected.body?.['code']).toBe(ErrorCode.INVALID_BODY);
    }
    // Whatever isn't the nickname doesn't sneak in through the same route.
    const withRoles = await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, {
      nick: 'Ana',
      roles: [],
    });
    expect(withRoles.status).toBe(400);
    expect(await storedNickname(m.guildId, luis.user.id)).toBe('a'.repeat(32));
  });

  it('without CHANGE_NICKNAME, no; and the owner, always', async () => {
    expect(
      (
        await m.asAna('PATCH', `/api/v1/guilds/${m.guildId}/roles/${m.everyone}`, {
          permissions: (DEFAULT_EVERYONE_PERMISSIONS & ~Permission.CHANGE_NICKNAME).toString(),
        })
      ).status,
    ).toBe(200);
    const without = await setMine(luis.client, 'No me dejan');
    expect(without.status).toBe(403);
    expect(without.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
    expect(await storedNickname(m.guildId, luis.user.id)).toBe('a'.repeat(32));

    expect((await setMine(m.asAna, 'La Jefa')).status).toBe(200);
    expect(await storedNickname(m.guildId, m.ana.id)).toBe('La Jefa');
  });

  it('in a server you are not in, 404', async () => {
    const outsider = actingAs(await createUser());
    expect((await setMine(outsider, 'Intruso')).status).toBe(404);
  });
});

describe('someone else’s nickname', () => {
  let m: Setup;
  let mod: { user: User; client: Client };
  let peer: { user: User; client: Client };
  let boss: { user: User; client: Client };
  let luis: { user: User; client: Client };
  const setTheirs = (client: Client, userId: string, nick: unknown) =>
    client('PATCH', `/api/v1/guilds/${m.guildId}/members/${userId}`, { nick });

  beforeAll(async () => {
    m = await setUp();
    // New roles go in at the bottom: Jefe ends up above Mods.
    const bossRole = await createRole(m, 'Jefe', Permission.KICK_MEMBERS);
    const modsRole = await createRole(m, 'Mods', Permission.MANAGE_NICKNAMES);
    mod = await join(m);
    peer = await join(m);
    boss = await join(m);
    luis = await join(m);
    await giveRole(m, mod.user.id, modsRole);
    await giveRole(m, peer.user.id, modsRole);
    await giveRole(m, boss.user.id, bossRole);
  }, 60_000);

  it('with MANAGE_NICKNAMES, that of someone below', async () => {
    const set = await setTheirs(mod.client, luis.user.id, 'Novato');
    expect(set.status).toBe(200);
    expect(set.body?.['nickname']).toBe('Novato');
    expect(await storedNickname(m.guildId, luis.user.id)).toBe('Novato');

    expect((await setTheirs(mod.client, luis.user.id, null)).body?.['nickname']).toBeNull();
    expect(await storedNickname(m.guildId, luis.user.id)).toBeNull();
  });

  it('at the same level or above, no', async () => {
    for (const other of [peer, boss]) {
      const rejected = await setTheirs(mod.client, other.user.id, 'No');
      expect(rejected.status).toBe(403);
      expect(rejected.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
      expect(await storedNickname(m.guildId, other.user.id)).toBeNull();
    }
  });

  it('without MANAGE_NICKNAMES, no, even from above', async () => {
    expect((await setTheirs(boss.client, luis.user.id, 'No')).status).toBe(403);
    expect((await setTheirs(luis.client, mod.user.id, 'No')).status).toBe(403);
  });

  it('only the owner changes the owner’s; the owner, anyone’s', async () => {
    expect((await setTheirs(mod.client, m.ana.id, 'No')).status).toBe(403);
    expect((await setTheirs(m.asAna, boss.user.id, 'Jefazo')).status).toBe(200);
    expect(await storedNickname(m.guildId, boss.user.id)).toBe('Jefazo');
    // With your own id it's the same as `@me`.
    expect((await setTheirs(m.asAna, m.ana.id, 'Yo')).status).toBe(200);
    expect(await storedNickname(m.guildId, m.ana.id)).toBe('Yo');
  });

  it('to someone who is not in, 404', async () => {
    const outsider = await createUser();
    const rejected = await setTheirs(m.asAna, outsider.id, 'Nadie');
    expect(rejected.status).toBe(404);
    expect(rejected.body?.['code']).toBe(ErrorCode.UNKNOWN_USER);
  });

  it('goes to the audit log as member_update with changes.nick, from and to', async () => {
    expect((await setTheirs(mod.client, luis.user.id, 'Primero')).status).toBe(200);
    expect((await setTheirs(mod.client, luis.user.id, 'Segundo')).status).toBe(200);
    const log = (await m.asAna('GET', `/api/v1/guilds/${m.guildId}/audit-logs`))
      .body as unknown as {
      action: string;
      actor: { id: string } | null;
      targetId: string;
      changes: { nick: { before: string | null; after: string | null } };
    }[];
    const luisEntries = log.filter(
      (e) => e.action === 'member_update' && e.targetId === luis.user.id,
    );
    expect(luisEntries[0]).toMatchObject({
      actor: { id: mod.user.id },
      changes: { nick: { before: 'Primero', after: 'Segundo' } },
    });
    expect(luisEntries[1]?.changes.nick).toMatchObject({ before: null, after: 'Primero' });

    // The same again writes nothing.
    expect((await setTheirs(mod.client, luis.user.id, 'Segundo')).status).toBe(200);
    const again = (await m.asAna('GET', `/api/v1/guilds/${m.guildId}/audit-logs`))
      .body as unknown as { action: string; targetId: string }[];
    expect(
      again.filter((e) => e.action === 'member_update' && e.targetId === luis.user.id),
    ).toHaveLength(luisEntries.length);
  });
});

describe('the event', () => {
  let m: Setup;
  let luis: { user: User; client: Client };
  let ear: Awaited<ReturnType<typeof listen>>;

  beforeAll(async () => {
    m = await setUp();
    luis = await join(m);
    ear = await listen(m.guildId);
  }, 30_000);

  afterAll(async () => {
    await ear.close();
  });

  it('GUILD_MEMBER_UPDATE to the whole server, with the member, without dropping the access cache', async () => {
    expect(
      (await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, { nick: 'Luisito' }))
        .status,
    ).toBe(200);
    const event = await waitFor(() =>
      ear
        .events()
        .find(
          (e) =>
            e.event === GatewayEvent.GUILD_MEMBER_UPDATE &&
            (e.data['user'] as { id: string }).id === luis.user.id,
        ),
    );
    expect(event.data).toMatchObject({
      guildId: m.guildId,
      nickname: 'Luisito',
      roleIds: [],
    });
    expect(typeof event.data['joinedAt']).toBe('string');
    // A nickname doesn't change who sees what: not a single invalidation for this server.
    expect(ear.invalidations()).toHaveLength(0);

    // The same again notifies nobody.
    const before = ear.events().length;
    expect(
      (await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, { nick: 'Luisito' }))
        .status,
    ).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ear.events()).toHaveLength(before);
  });
});

describe('in a DM or a group', () => {
  it('there are no nicknames: 404, as on any server route', async () => {
    const m = await setUp();
    const luis = await join(m);
    const dm = await m.asAna('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.user.id],
    });
    expect(dm.status).toBeLessThan(300);
    const channelId = String(dm.body?.['channelId'] ?? dm.body?.['id']);
    const [channel] = await db
      .select({ guildId: schema.channels.guildId })
      .from(schema.channels)
      .where(eq(schema.channels.id, BigInt(channelId)))
      .limit(1);
    const dmGuild = channel?.guildId.toString() ?? '';
    expect(dmGuild).not.toBe('');

    const mine = await m.asAna('PATCH', `/api/v1/guilds/${dmGuild}/members/@me`, { nick: 'Yo' });
    expect(mine.status).toBe(404);
    expect(mine.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    const theirs = await m.asAna('PATCH', `/api/v1/guilds/${dmGuild}/members/${luis.user.id}`, {
      nick: 'Tú',
    });
    expect(theirs.status).toBe(404);
    expect(await storedNickname(dmGuild, luis.user.id)).toBeNull();
  }, 30_000);
});

describe('AutoMod', () => {
  let m: Setup;
  let luis: { user: User; client: Client };
  let rules: string[] = [];

  beforeAll(async () => {
    m = await setUp();
    luis = await join(m);
    for (const rule of [
      {
        name: 'Palabrotas',
        type: 'keyword',
        config: { keywords: ['tonto'], allow: [] },
        actions: [{ type: 'block' }],
      },
      {
        name: 'Sin enlaces',
        type: 'links',
        config: { allowedDomains: [] },
        actions: [{ type: 'block' }],
      },
      {
        name: 'Solo avisa',
        type: 'keyword',
        config: { keywords: ['feo'], allow: [] },
        actions: [{ type: 'alert', channelId: m.general }],
      },
    ]) {
      const created = await m.asAna('POST', `/api/v1/guilds/${m.guildId}/automod/rules`, {
        ...rule,
        exemptRoleIds: [],
        exemptChannelIds: [],
      });
      if (created.status === 201) rules.push(String(created.body?.['id']));
    }
    expect(rules.length).toBeGreaterThanOrEqual(2);
  }, 30_000);

  afterAll(async () => {
    for (const id of rules) {
      await m.asAna('DELETE', `/api/v1/guilds/${m.guildId}/automod/rules/${id}`);
    }
    rules = [];
  });

  it('a blocking keyword rule stops it with 4020 and its rule, and it lands in the audit log', async () => {
    const stopped = await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, {
      nick: 'El Tonto',
    });
    expect(stopped.status).toBe(403);
    expect(stopped.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
    expect((stopped.body?.['details'] as { automod: unknown }).automod).toMatchObject({
      ruleName: 'Palabrotas',
      ruleType: 'keyword',
    });
    expect(await storedNickname(m.guildId, luis.user.id)).toBeNull();

    const entry = await waitFor(async () => {
      const rows = (await m.asAna('GET', `/api/v1/guilds/${m.guildId}/audit-logs`))
        .body as unknown as {
        action: string;
        targetId: string;
        changes: Record<string, unknown>;
      }[];
      return rows.find((f) => f.action === 'automod_block');
    });
    expect(entry.targetId).toBe(luis.user.id);
    expect(entry.changes['nickname']).toMatchObject({ after: { content: 'El Tonto' } });
    expect(entry.changes['message']).toBeUndefined();
  });

  it('the other rules don’t look at it, and one that only alerts doesn’t stop it', async () => {
    expect(
      (
        await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, {
          nick: 'ejemplo.com',
        })
      ).status,
    ).toBe(200);
    expect(
      (await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, { nick: 'El Feo' }))
        .status,
    ).toBe(200);
  });

  it('it doesn’t look at the owner, and removing the nickname has nothing to look at', async () => {
    expect(
      (
        await m.asAna('PATCH', `/api/v1/guilds/${m.guildId}/members/${luis.user.id}`, {
          nick: 'El Tonto',
        })
      ).status,
    ).toBe(200);
    expect(
      (await luis.client('PATCH', `/api/v1/guilds/${m.guildId}/members/@me`, { nick: null }))
        .status,
    ).toBe(200);
  });
});
