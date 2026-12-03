import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, Permission, MUTE_FOREVER } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Muting (docs/02 and docs/03, muting) against the real API (the one in the `.env`): a
 * server, a channel and a DM; that only what's yours gets muted (a server you're a member
 * of, a channel you see); the durations allowed; that it reaches your other sessions through
 * your channel; and that an `@everyone` doesn't count for whoever has the server or the
 * channel muted, but your name and your roles do. Since 0.0.24 also a whole category: the ones
 * your list shows, and an `@everyone` in its channels and their threads doesn't count either.
 *
 * It only touches what these tests create: their people, their server and their DM.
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
interface Server {
  readonly id: string;
  readonly channels: { id: string; type: string }[];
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
      username: `si${suffix}`,
      displayName: 'Silencio',
      email: `si${suffix}@ejemplo.com`,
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
      headers: {
        ...WEB,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as ApiResponse['body'],
    };
  };
}

/** What arrives through a person's Valkey channel: what the gateway hands out to their sessions. */
async function listen(userId: string) {
  const listener = valkey.duplicate();
  const received: { event: string; data: Record<string, unknown> }[] = [];
  listener.on('message', (_channel: string, message: string) => {
    received.push(JSON.parse(message) as (typeof received)[number]);
  });
  await listener.subscribe(`user:${userId}`);
  return {
    mutes: () => received.filter((r) => r.event === GatewayEvent.USER_MUTE_UPDATE),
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

async function guildMute(guildId: string, userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ mutedUntil: schema.guildMembers.mutedUntil })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row?.mutedUntil ?? null;
}

async function readStateRow(channelId: string, userId: string) {
  const [row] = await db
    .select()
    .from(schema.readStates)
    .where(
      and(
        eq(schema.readStates.channelId, BigInt(channelId)),
        eq(schema.readStates.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The limits on muting and on writing (five messages every five seconds): the test sends more. */
async function clearLimits(): Promise<void> {
  for (const pattern of ['rl:mute*', 'rl:message:*']) {
    let cursor = '0';
    do {
      const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await valkey.del(...keys);
    } while (cursor !== '0');
  }
}

describe('mute', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asEva: ReturnType<typeof actingAs>;
  let server: Server;
  let general: string;
  let hidden: string;
  let category: string;
  let dm: { guildId: string; channelId: string };
  let role: string;

  beforeAll(async () => {
    [ana, luis, eva] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asEva = actingAs(eva);
    server = (await asAna('POST', '/api/v1/guilds', { name: 'Silencios' }))
      .body as unknown as Server;
    general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    const create = async (body: object) =>
      (
        (await asAna('POST', `/api/v1/guilds/${server.id}/channels`, body)).body as {
          id: string;
        }
      ).id;
    hidden = await create({ type: 'text', name: 'privado' });
    category = await create({ type: 'category', name: 'Cosas' });
    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {}))
      .body as unknown as { code: string };
    expect((await asLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    // Luis doesn't see the private channel; Eva isn't in the server.
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${hidden}/permissions/${luis.id}`, {
          targetType: 'member',
          allow: '0',
          deny: Permission.VIEW_CHANNEL.toString(),
        })
      ).status,
    ).toBe(204);
    // A mentionable role that Luis has.
    role = (
      (
        await asAna('POST', `/api/v1/guilds/${server.id}/roles`, {
          name: 'Avisos',
          mentionable: true,
        })
      ).body as { id: string }
    ).id;
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role}`)).status,
    ).toBe(204);
    // And a DM between Luis and Eva.
    const opened = (await asLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [eva.id] }))
      .body as { guildId: string; channelId: string };
    dm = { guildId: opened.guildId, channelId: opened.channelId };
  }, 30_000);

  beforeEach(async () => {
    await clearLimits();
  });

  afterAll(async () => {
    await clearLimits();
    await asAna('DELETE', `/api/v1/guilds/${server.id}`);
  });

  it('muting a server: it is stored, comes back as it ends up and reaches your sessions', async () => {
    const listening = await listen(luis.id);
    const before = Date.now();
    const set = await asLuis('PUT', `/api/v1/users/@me/guilds/${server.id}/mute`, {
      durationSeconds: 3600,
    });
    expect(set.status).toBe(200);
    expect(set.body?.['scope']).toBe('guild');
    expect(set.body?.['id']).toBe(server.id);
    const until = Date.parse(String(set.body?.['until']));
    expect(until).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect((await guildMute(server.id, luis.id))?.getTime()).toBe(until);
    // Nothing changes for Ana: the mute is Luis's.
    expect(await guildMute(server.id, ana.id)).toBeNull();

    const [event] = await waitFor(() => (listening.mutes().length > 0 ? listening.mutes() : null));
    expect(event?.data).toEqual({
      scope: 'guild',
      id: server.id,
      muted: true,
      until: new Date(until).toISOString(),
    });

    // Until turned back on: no time going out, the endless one in the database.
    const endless = await asLuis('PUT', `/api/v1/users/@me/guilds/${server.id}/mute`, {
      durationSeconds: null,
    });
    expect(endless.status).toBe(200);
    expect(endless.body?.['until']).toBeNull();
    expect(await guildMute(server.id, luis.id)).toEqual(MUTE_FOREVER);

    // Removing it, also twice in a row.
    const removed = await asLuis('DELETE', `/api/v1/users/@me/guilds/${server.id}/mute`);
    expect(removed.status).toBe(204);
    expect(await guildMute(server.id, luis.id)).toBeNull();
    expect((await asLuis('DELETE', `/api/v1/users/@me/guilds/${server.id}/mute`)).status).toBe(204);
    await waitFor(() => (listening.mutes().length >= 4 ? true : null));
    expect(listening.mutes()[2]?.data).toEqual({
      scope: 'guild',
      id: server.id,
      muted: false,
      until: null,
    });
    await listening.close();
  });

  it('a DM or a group is muted through its guild', async () => {
    const set = await asLuis('PUT', `/api/v1/users/@me/guilds/${dm.guildId}/mute`, {
      durationSeconds: 900,
    });
    expect(set.status).toBe(200);
    expect(await guildMute(dm.guildId, luis.id)).not.toBeNull();
    // Only for Luis.
    expect(await guildMute(dm.guildId, eva.id)).toBeNull();
    expect((await asLuis('DELETE', `/api/v1/users/@me/guilds/${dm.guildId}/mute`)).status).toBe(
      204,
    );
    // Its channel isn't muted separately: it's the whole conversation.
    const byChannel = await asLuis('PUT', `/api/v1/users/@me/channels/${dm.channelId}/mute`, {
      durationSeconds: 900,
    });
    expect(byChannel.status).toBe(404);
    expect(byChannel.body?.['code']).toBe(ErrorCode.UNKNOWN_CHANNEL);
  });

  it('muting a channel you have never read doesn’t mark it read, and removing it doesn’t touch what was read', async () => {
    expect(await readStateRow(general, luis.id)).toBeNull();
    const set = await asLuis('PUT', `/api/v1/users/@me/channels/${general}/mute`, {
      durationSeconds: 28_800,
    });
    expect(set.status).toBe(200);
    expect(set.body?.['scope']).toBe('channel');
    const row = await readStateRow(general, luis.id);
    expect(row?.lastReadMessageId).toBeNull();
    expect(row?.mentionCount).toBe(0);
    expect(row?.mutedUntil).not.toBeNull();

    expect((await asLuis('DELETE', `/api/v1/users/@me/channels/${general}/mute`)).status).toBe(204);
    expect((await readStateRow(general, luis.id))?.mutedUntil).toBeNull();
  });

  it('only what’s yours: not a server you aren’t a member of, nor a channel you can’t see', async () => {
    const foreign = await asEva('PUT', `/api/v1/users/@me/guilds/${server.id}/mute`, {
      durationSeconds: 900,
    });
    expect(foreign.status).toBe(404);
    expect(foreign.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    expect((await asEva('DELETE', `/api/v1/users/@me/guilds/${server.id}/mute`)).status).toBe(404);

    for (const channel of [hidden, '1234567890']) {
      const unseen = await asLuis('PUT', `/api/v1/users/@me/channels/${channel}/mute`, {
        durationSeconds: 900,
      });
      expect(unseen.status).toBe(404);
      expect(unseen.body?.['code']).toBe(ErrorCode.UNKNOWN_CHANNEL);
    }
    expect(await readStateRow(hidden, luis.id)).toBeNull();
    // Eva can't mute a channel of a server she isn't in either.
    expect(
      (await asEva('PUT', `/api/v1/users/@me/channels/${general}/mute`, { durationSeconds: 900 }))
        .status,
    ).toBe(404);
  });

  it('only the menu’s durations, and with a session', async () => {
    for (const body of [{ durationSeconds: 60 }, { durationSeconds: '3600' }, {}, null]) {
      const bad = await asLuis('PUT', `/api/v1/users/@me/guilds/${server.id}/mute`, body);
      expect(bad.status).toBe(400);
    }
    expect(await guildMute(server.id, luis.id)).toBeNull();
    const noSession = await fetch(`${API}/api/v1/users/@me/guilds/${server.id}/mute`, {
      method: 'PUT',
      headers: { ...WEB, 'content-type': 'application/json' },
      body: JSON.stringify({ durationSeconds: 900 }),
    });
    expect(noSession.status).toBe(401);
  });

  it('an @everyone doesn’t count for whoever has it muted; their name and their roles do', async () => {
    const mentions = async () => (await readStateRow(general, luis.id))?.mentionCount ?? 0;
    const write = async (content: string) => {
      await clearLimits();
      expect(
        (await asAna('POST', `/api/v1/channels/${general}/messages`, { content })).status,
      ).toBe(201);
    };
    // It's counted after replying: we wait for the counter, and a message with their name at
    // the end says that what came before has already been counted (they go in order).
    const waitForCount = async (count: number) => {
      await waitFor(async () => ((await mentions()) === count ? true : null));
    };

    const start = await mentions();
    // Without a mute, @everyone counts.
    await write('@everyone hola');
    await waitForCount(start + 1);

    // With the server muted, @everyone doesn't; their name and their role do.
    await asLuis('PUT', `/api/v1/users/@me/guilds/${server.id}/mute`, { durationSeconds: 900 });
    await write('@everyone otra vez');
    await write(`<@${luis.id}> esto es para ti`);
    await waitForCount(start + 2);
    await write(`<@&${role}> y para tu rol`);
    await waitForCount(start + 3);
    await asLuis('DELETE', `/api/v1/users/@me/guilds/${server.id}/mute`);

    // With the channel muted, the same.
    await asLuis('PUT', `/api/v1/users/@me/channels/${general}/mute`, { durationSeconds: null });
    await write('@everyone en el canal silenciado');
    await write(`<@${luis.id}> pero a ti sí`);
    await waitForCount(start + 4);
    await asLuis('DELETE', `/api/v1/users/@me/channels/${general}/mute`);

    // Without a mute, it counts again.
    await write('@everyone ya sin silencio');
    await waitForCount(start + 5);
  }, 30_000);

  describe('a category (Klang 0.0.24)', () => {
    let inside: string;
    let closed: string;
    let empty: string;

    beforeAll(async () => {
      const create = async (body: object) =>
        (
          (await asAna('POST', `/api/v1/guilds/${server.id}/channels`, body)).body as {
            id: string;
          }
        ).id;
      inside = await create({ type: 'text', name: 'dentro', parentId: category });
      // A category Luis doesn't see, with a channel he does see inside: his list shows it.
      closed = await create({ type: 'category', name: 'Cerrada' });
      const open = await create({ type: 'text', name: 'abierto', parentId: closed });
      // And one he doesn't see, with nothing inside for him: it doesn't exist for him.
      empty = await create({ type: 'category', name: 'Vacía' });
      const overwrite = (channel: string, allow: bigint, deny: bigint) =>
        asAna('PUT', `/api/v1/channels/${channel}/permissions/${luis.id}`, {
          targetType: 'member',
          allow: allow.toString(),
          deny: deny.toString(),
        });
      expect((await overwrite(closed, 0n, Permission.VIEW_CHANNEL)).status).toBe(204);
      expect((await overwrite(empty, 0n, Permission.VIEW_CHANNEL)).status).toBe(204);
      expect((await overwrite(open, Permission.VIEW_CHANNEL, 0n)).status).toBe(204);
    }, 30_000);

    it('is muted like a channel, in the category’s row, and reaches your sessions', async () => {
      const listening = await listen(luis.id);
      const set = await asLuis('PUT', `/api/v1/users/@me/channels/${category}/mute`, {
        durationSeconds: 3600,
      });
      expect(set.status).toBe(200);
      expect(set.body?.['scope']).toBe('channel');
      expect(set.body?.['id']).toBe(category);
      const row = await readStateRow(category, luis.id);
      expect(row?.mutedUntil).not.toBeNull();
      expect(row?.lastReadMessageId).toBeNull();
      // Its channels keep their own (none): the category's mute covers them.
      expect((await readStateRow(inside, luis.id))?.mutedUntil ?? null).toBeNull();
      const [event] = await waitFor(() =>
        listening.mutes().length > 0 ? listening.mutes() : null,
      );
      expect(event?.data).toMatchObject({ scope: 'channel', id: category, muted: true });

      const removed = await asLuis('DELETE', `/api/v1/users/@me/channels/${category}/mute`);
      expect(removed.status).toBe(204);
      expect((await readStateRow(category, luis.id))?.mutedUntil).toBeNull();
      await listening.close();
    });

    it('only the ones your list shows: a closed one with something open inside, yes', async () => {
      const shown = await asLuis('PUT', `/api/v1/users/@me/channels/${closed}/mute`, {
        durationSeconds: 900,
      });
      expect(shown.status).toBe(200);
      expect((await asLuis('DELETE', `/api/v1/users/@me/channels/${closed}/mute`)).status).toBe(
        204,
      );

      const unseen = await asLuis('PUT', `/api/v1/users/@me/channels/${empty}/mute`, {
        durationSeconds: 900,
      });
      expect(unseen.status).toBe(404);
      expect(unseen.body?.['code']).toBe(ErrorCode.UNKNOWN_CHANNEL);
      expect((await asLuis('DELETE', `/api/v1/users/@me/channels/${empty}/mute`)).status).toBe(404);
      expect(await readStateRow(empty, luis.id)).toBeNull();
      // Nor a category of a server you aren't in.
      const foreign = await asEva('PUT', `/api/v1/users/@me/channels/${category}/mute`, {
        durationSeconds: 900,
      });
      expect(foreign.status).toBe(404);
    });

    it('an @everyone in its channels and their threads doesn’t count; your name does', async () => {
      const created = (await asAna('POST', `/api/v1/channels/${inside}/threads`, { name: 'Hilo' }))
        .body as { thread?: { id: string }; id?: string };
      const thread = created.thread?.id ?? created.id ?? '';
      expect(thread).not.toBe('');
      expect((await asLuis('PUT', `/api/v1/channels/${thread}/members/@me`)).status).toBe(204);

      const mentions = async (channel: string) =>
        (await readStateRow(channel, luis.id))?.mentionCount ?? 0;
      const write = async (channel: string, content: string) => {
        await clearLimits();
        expect(
          (await asAna('POST', `/api/v1/channels/${channel}/messages`, { content })).status,
        ).toBe(201);
      };
      const waitForCount = async (channel: string, count: number) => {
        await waitFor(async () => ((await mentions(channel)) === count ? true : null));
      };

      const start = await mentions(inside);
      const startThread = await mentions(thread);
      // Without a mute, @everyone counts, in the channel and in the followed thread.
      await write(inside, '@everyone hola');
      await waitForCount(inside, start + 1);
      await write(thread, '@everyone en el hilo');
      await waitForCount(thread, startThread + 1);

      // With the category muted, it doesn't; their name does.
      await asLuis('PUT', `/api/v1/users/@me/channels/${category}/mute`, { durationSeconds: null });
      await write(inside, '@everyone silenciado');
      await write(inside, `<@${luis.id}> pero a ti sí`);
      await waitForCount(inside, start + 2);
      await write(thread, '@everyone en el hilo silenciado');
      await write(thread, `<@${luis.id}> y en el hilo también`);
      await waitForCount(thread, startThread + 2);

      // A thread is also muted with its channel, as on the client.
      await asLuis('DELETE', `/api/v1/users/@me/channels/${category}/mute`);
      await asLuis('PUT', `/api/v1/users/@me/channels/${inside}/mute`, { durationSeconds: null });
      await write(thread, '@everyone con el canal silenciado');
      await write(thread, `<@${luis.id}> otra vez`);
      await waitForCount(thread, startThread + 3);
      await asLuis('DELETE', `/api/v1/users/@me/channels/${inside}/mute`);

      // Without a mute, it counts again.
      await write(inside, '@everyone ya sin silencio');
      await waitForCount(inside, start + 3);
    }, 30_000);
  });
});
