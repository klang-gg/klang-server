import { and, count, createDatabase, eq, schema } from '@klang/db';
import { ErrorCode, Permission, type Message } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Removing other people's reactions (docs/04, removing others' reactions), against the
 * real API (the one in `.env`, like reaction-users.test.ts): the three routes with and without
 * `MANAGE_MESSAGES`, with the permission denied by an overwrite, in a DM (never), with an
 * emoji that isn't there, and that what's removed leaves nothing dangling: no rows, no counts,
 * no "yours". And each one's event, through the server's channel in Valkey.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

const VIEW_CHANNEL = 1n << 0n;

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

/** Creating a server requires a registered account (the anonymous one can't). */
async function register(user: User): Promise<string> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `m${suffix}`,
      displayName: 'Moderadora',
      email: `m${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return `m${suffix}`;
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

function asUser(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    // Reacting and removing have their bucket (docs/01): if it runs out, wait and retry.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: { ...ORIGIN, cookie: user.cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (response.status === 429 && attempt < 70) {
        await new Promise((done) => setTimeout(done, 1_000));
        continue;
      }
      return {
        status: response.status,
        body: text === '' ? null : (JSON.parse(text) as unknown),
      };
    }
  };
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });
const subscriber = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
const events: { event: string; data: Record<string, unknown> }[] = [];

afterAll(async () => {
  subscriber.disconnect();
  await sql.end();
});

describe('removing other people’s reactions', () => {
  /** Server owner. */
  let ana: User;
  /** Reacts. */
  let luis: User;
  /** Moderator: a role with `MANAGE_MESSAGES`. */
  let bea: User;
  /** Plain member. */
  let carla: User;
  let asAna: ReturnType<typeof asUser>;
  let asLuis: ReturnType<typeof asUser>;
  let asBea: ReturnType<typeof asUser>;
  let asCarla: ReturnType<typeof asUser>;
  let server: string;
  let general: string;
  /** A channel where the moderation role is denied `MANAGE_MESSAGES` with an overwrite. */
  let unmoderated: string;
  /** A channel Bea doesn't see. */
  let privateChannel: string;
  let dm: string;

  const reactions = (channel: string, id: string) =>
    `/api/v1/channels/${channel}/messages/${id}/reactions`;
  const ofEmoji = (channel: string, id: string, emoji: string) =>
    `${reactions(channel, id)}/${encodeURIComponent(emoji)}`;

  const react = async (
    who: ReturnType<typeof asUser>,
    channel: string,
    id: string,
    emoji: string,
  ) => {
    expect((await who('PUT', `${ofEmoji(channel, id, emoji)}/@me`)).status).toBe(204);
  };

  const write = async (who: ReturnType<typeof asUser>, channel: string): Promise<string> => {
    const created = await who('POST', `/api/v1/channels/${channel}/messages`, { content: 'hola' });
    expect(created.status).toBe(201);
    return (created.body as { id: string }).id;
  };

  /** A message from Ana with 👍 from Ana, Luis and Carla, and ❤️ from Luis and Carla. */
  const messageWithReactions = async (channel: string): Promise<string> => {
    const id = await write(asAna, channel);
    for (const who of [asAna, asLuis, asCarla]) await react(who, channel, id, '👍');
    for (const who of [asLuis, asCarla]) await react(who, channel, id, '❤️');
    return id;
  };

  /** The real rows: what's in `reactions` for that message, per emoji. */
  const rows = async (messageId: string): Promise<Record<string, number>> => {
    const r = schema.reactions;
    const perEmoji = await db
      .select({ emoji: r.emoji, total: count() })
      .from(r)
      .where(eq(r.messageId, BigInt(messageId)))
      .groupBy(r.emoji)
      .limit(50);
    return Object.fromEntries(perEmoji.map((f) => [f.emoji, f.total]));
  };

  /** The message as someone sees it: its counts and its "yours". */
  const seenBy = async (
    who: ReturnType<typeof asUser>,
    channel: string,
    id: string,
  ): Promise<Message['reactions']> => {
    const page = (await who('GET', `/api/v1/channels/${channel}/messages?limit=50`))
      .body as Message[];
    const message = page.find((m) => m.id === id);
    if (!message) throw new Error('The message is not on the page.');
    return message.reactions;
  };

  const waitForEvent = async (
    event: string,
    matches: (data: Record<string, unknown>) => boolean,
  ) => {
    await expect
      .poll(() => events.some((e) => e.event === event && matches(e.data)), { timeout: 5_000 })
      .toBe(true);
  };

  beforeAll(async () => {
    ana = await createUser();
    ana = { ...ana, username: await register(ana) };
    [luis, bea, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = asUser(ana);
    asLuis = asUser(luis);
    asBea = asUser(bea);
    asCarla = asUser(carla);

    // A DM between Ana and Luis (you need to be friends to open it).
    await asLuis('POST', '/api/v1/users/@me/relationships', { username: ana.username });
    await asAna('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'friend' });
    dm = (
      (await asLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
        channelId: string;
      }
    ).channelId;

    const created = (await asAna('POST', '/api/v1/guilds', { name: 'Moderar reacciones' }))
      .body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    server = created.id;
    general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const createChannel = async (name: string) =>
      (
        (await asAna('POST', `/api/v1/guilds/${server}/channels`, { type: 'text', name })).body as {
          id: string;
        }
      ).id;
    unmoderated = await createChannel('sin-moderar');
    privateChannel = await createChannel('privado');

    const role = (
      (await asAna('POST', `/api/v1/guilds/${server}/roles`, {
        name: 'Moderación',
        permissions: Permission.MANAGE_MESSAGES.toString(),
      })) as { body: { id: string } }
    ).body.id;
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${unmoderated}/permissions/${role}`, {
          targetType: 'role',
          allow: '0',
          deny: Permission.MANAGE_MESSAGES.toString(),
        })
      ).status,
    ).toBeLessThan(300);
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${privateChannel}/permissions/${everyone}`, {
          targetType: 'role',
          allow: '0',
          deny: VIEW_CHANNEL.toString(),
        })
      ).status,
    ).toBeLessThan(300);

    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    for (const who of [asLuis, asBea, asCarla]) {
      expect((await who('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    }
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${bea.id}/roles/${role}`)).status,
    ).toBe(204);

    await subscriber.subscribe(`guild:${server}`);
    subscriber.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: Record<string, unknown> });
    });
  }, 60_000);

  it('without MANAGE_MESSAGES nothing is removed from anyone (403), and nothing changes', async () => {
    const id = await messageWithReactions(general);
    for (const [method, route] of [
      ['DELETE', `${ofEmoji(general, id, '👍')}/${luis.id}`],
      ['DELETE', ofEmoji(general, id, '👍')],
      ['DELETE', reactions(general, id)],
    ] as const) {
      const response = await asCarla(method, route);
      expect(response.status, route).toBe(403);
      expect((response.body as { code: number }).code).toBe(ErrorCode.MISSING_PERMISSIONS);
    }
    expect(await rows(id)).toEqual({ '👍': 3, '❤️': 2 });
  });

  it('with MANAGE_MESSAGES it removes one person’s: their row, their count, their "yours" and the event', async () => {
    const id = await messageWithReactions(general);
    expect((await asBea('DELETE', `${ofEmoji(general, id, '👍')}/${luis.id}`)).status).toBe(204);

    expect(await rows(id)).toEqual({ '👍': 2, '❤️': 2 });
    const seenByLuis = await seenBy(asLuis, general, id);
    expect(seenByLuis.find((r) => r.emoji === '👍')).toEqual({ emoji: '👍', count: 2, me: false });
    expect(seenByLuis.find((r) => r.emoji === '❤️')).toEqual({ emoji: '❤️', count: 2, me: true });
    const who = (await asBea('GET', ofEmoji(general, id, '👍'))).body as { id: string }[];
    expect(who.map((p) => p.id)).not.toContain(luis.id);
    await waitForEvent(
      'MESSAGE_REACTION_REMOVE',
      (d) => d['messageId'] === id && d['userId'] === luis.id && d['emoji'] === '👍',
    );
    expect(
      events.find((e) => e.event === 'MESSAGE_REACTION_REMOVE' && e.data['messageId'] === id)?.data,
    ).toEqual({
      messageId: id,
      channelId: general,
      guildId: server,
      userId: luis.id,
      emoji: '👍',
    });

    // Again: it wasn't there any more, 204 and no event.
    const before = events.length;
    expect((await asBea('DELETE', `${ofEmoji(general, id, '👍')}/${luis.id}`)).status).toBe(204);
    await new Promise((done) => setTimeout(done, 300));
    // No removal: the setup's own MESSAGE_REACTION_ADD can still be arriving through Valkey.
    expect(
      events
        .slice(before)
        .filter((e) => e.data['messageId'] === id && e.event.startsWith('MESSAGE_REACTION_REMOVE')),
    ).toEqual([]);
  });

  it('removes all of one emoji: the rest stay', async () => {
    const id = await messageWithReactions(general);
    expect((await asBea('DELETE', ofEmoji(general, id, '👍'))).status).toBe(204);

    expect(await rows(id)).toEqual({ '❤️': 2 });
    expect(await seenBy(asAna, general, id)).toEqual([{ emoji: '❤️', count: 2, me: false }]);
    expect((await asBea('GET', ofEmoji(general, id, '👍'))).body).toEqual([]);
    await waitForEvent(
      'MESSAGE_REACTION_REMOVE_EMOJI',
      (d) => d['messageId'] === id && d['emoji'] === '👍',
    );
    expect(
      events.find((e) => e.event === 'MESSAGE_REACTION_REMOVE_EMOJI' && e.data['messageId'] === id)
        ?.data,
    ).toEqual({ messageId: id, channelId: general, guildId: server, emoji: '👍' });
  });

  it('removes all of the message’s', async () => {
    const id = await messageWithReactions(general);
    expect((await asBea('DELETE', reactions(general, id))).status).toBe(204);

    expect(await rows(id)).toEqual({});
    expect(await seenBy(asLuis, general, id)).toEqual([]);
    await waitForEvent('MESSAGE_REACTION_REMOVE_ALL', (d) => d['messageId'] === id);
    expect(
      events.find((e) => e.event === 'MESSAGE_REACTION_REMOVE_ALL' && e.data['messageId'] === id)
        ?.data,
    ).toEqual({ messageId: id, channelId: general, guildId: server });

    // With none left: 204 and no event.
    const before = events.length;
    expect((await asBea('DELETE', reactions(general, id))).status).toBe(204);
    await new Promise((done) => setTimeout(done, 300));
    // No removal: the setup's own MESSAGE_REACTION_ADD can still be arriving through Valkey.
    expect(
      events
        .slice(before)
        .filter((e) => e.data['messageId'] === id && e.event.startsWith('MESSAGE_REACTION_REMOVE')),
    ).toEqual([]);
  });

  it('an emoji that is not there: 204 without event; one that is not an emoji, 400; a message that is not there, 404', async () => {
    const id = await messageWithReactions(general);
    const before = events.length;
    expect((await asBea('DELETE', ofEmoji(general, id, '🎉'))).status).toBe(204);
    expect((await asBea('DELETE', `${ofEmoji(general, id, '🎉')}/${luis.id}`)).status).toBe(204);
    // A server emoji the message doesn't have, neither.
    expect((await asBea('DELETE', ofEmoji(general, id, 'gato:123456789'))).status).toBe(204);
    await new Promise((done) => setTimeout(done, 300));
    // No removal: the setup's own MESSAGE_REACTION_ADD can still be arriving through Valkey.
    expect(
      events
        .slice(before)
        .filter((e) => e.data['messageId'] === id && e.event.startsWith('MESSAGE_REACTION_REMOVE')),
    ).toEqual([]);
    expect(await rows(id)).toEqual({ '👍': 3, '❤️': 2 });

    expect((await asBea('DELETE', ofEmoji(general, id, 'hola'))).status).toBe(400);
    expect((await asBea('DELETE', `${ofEmoji(general, id, '👍')}/abc`)).status).toBe(400);

    const missing = await asBea('DELETE', reactions(general, '123456789'));
    expect(missing.status).toBe(404);
    expect((missing.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_MESSAGE);
    // Nor through another channel's URL.
    expect((await asBea('DELETE', ofEmoji(unmoderated, id, '👍'))).status).toBe(403);
    expect((await asAna('DELETE', ofEmoji(unmoderated, id, '👍'))).status).toBe(404);
    // Nor a deleted one: its reactions already went with it.
    expect((await asAna('DELETE', `/api/v1/channels/${general}/messages/${id}`)).status).toBe(204);
    expect((await asBea('DELETE', reactions(general, id))).status).toBe(404);
  });

  it('a server emoji is found by its id, even if requested with another name', async () => {
    const id = await write(asAna, general);
    // Inserted by hand with the stored key: uploading a real emoji isn't what's being tested.
    await db.insert(schema.reactions).values([
      { messageId: BigInt(id), userId: BigInt(luis.id), emoji: 'gato:987654321' },
      { messageId: BigInt(id), userId: BigInt(carla.id), emoji: 'gato:987654321' },
    ]);
    expect(
      (await asBea('DELETE', `${ofEmoji(general, id, 'michi:987654321')}/${luis.id}`)).status,
    ).toBe(204);
    await waitForEvent(
      'MESSAGE_REACTION_REMOVE',
      (d) => d['messageId'] === id && d['emoji'] === 'gato:987654321',
    );
    expect(await rows(id)).toEqual({ 'gato:987654321': 1 });
    expect((await asBea('DELETE', ofEmoji(general, id, 'otro:987654321'))).status).toBe(204);
    await waitForEvent(
      'MESSAGE_REACTION_REMOVE_EMOJI',
      (d) => d['messageId'] === id && d['emoji'] === 'gato:987654321',
    );
    expect(await rows(id)).toEqual({});
  });

  it('denied by an overwrite on the channel, the role cannot; the owner can', async () => {
    const id = await messageWithReactions(unmoderated);
    for (const route of [
      `${ofEmoji(unmoderated, id, '👍')}/${luis.id}`,
      ofEmoji(unmoderated, id, '👍'),
      reactions(unmoderated, id),
    ]) {
      const response = await asBea('DELETE', route);
      expect(response.status, route).toBe(403);
      expect((response.body as { code: number }).code).toBe(ErrorCode.MISSING_PERMISSIONS);
    }
    expect(await rows(id)).toEqual({ '👍': 3, '❤️': 2 });

    // The owner can do everything (docs/04, step 1).
    expect((await asAna('DELETE', `${ofEmoji(unmoderated, id, '👍')}/${luis.id}`)).status).toBe(
      204,
    );
    expect((await asAna('DELETE', reactions(unmoderated, id))).status).toBe(204);
    expect(await rows(id)).toEqual({});
  });

  it('in a channel they do not see: 404, as if it did not exist', async () => {
    const id = await write(asAna, privateChannel);
    await react(asAna, privateChannel, id, '👍');
    const response = await asBea('DELETE', reactions(privateChannel, id));
    expect(response.status).toBe(404);
    expect((response.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_CHANNEL);
    expect(await rows(id)).toEqual({ '👍': 1 });
  });

  it('in a DM nobody removes the other’s: there is no MANAGE_MESSAGES', async () => {
    const id = await write(asAna, dm);
    await react(asLuis, dm, id, '👍');
    await react(asAna, dm, id, '👍');
    for (const route of [
      `${ofEmoji(dm, id, '👍')}/${luis.id}`,
      ofEmoji(dm, id, '👍'),
      reactions(dm, id),
    ]) {
      const response = await asAna('DELETE', route);
      expect(response.status, route).toBe(403);
      expect((response.body as { code: number }).code).toBe(ErrorCode.MISSING_PERMISSIONS);
    }
    // Not even her own through this route: yours is removed with `@me`.
    expect((await asAna('DELETE', `${ofEmoji(dm, id, '👍')}/${ana.id}`)).status).toBe(403);
    expect(await rows(id)).toEqual({ '👍': 2 });
    const r = schema.reactions;
    const luisRow = await db
      .select({ userId: r.userId })
      .from(r)
      .where(and(eq(r.messageId, BigInt(id)), eq(r.userId, BigInt(luis.id))))
      .limit(1);
    expect(luisRow).toHaveLength(1);
  });
});
