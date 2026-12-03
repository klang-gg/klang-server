import { and, createDatabase, eq, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Who has reacted (`GET …/reactions/:emoji`), against the real API (the one in `.env`, like
 * encuestas.test.ts). What matters: that whoever reads the channel sees it and nobody else,
 * that it paginates by id with a cursor and its cap, the 404 of a message that isn't there,
 * and that a server emoji is found by its id.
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
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

/** Creating a server needs a registered account (an anonymous one can't). */
async function register(user: User): Promise<string> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `r${suffix}`,
      displayName: 'Reaccionadora',
      email: `r${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return `r${suffix}`;
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    // Reacting and asking have their own bucket (docs/01): if it runs out, wait and retry.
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
        body: text === '' ? null : (JSON.parse(text) as unknown),
      };
    }
  };
}

interface Reactor {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly nickname: string | null;
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

describe('who has reacted', () => {
  let ana: User;
  let luis: User;
  let bea: User;
  /** An outsider: neither in the server nor in the DM. */
  let carla: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let byBea: ReturnType<typeof as>;
  let byCarla: ReturnType<typeof as>;
  let guild: { id: string; general: string; hidden: string };
  let dm: string;
  /** Ana's message in #general with 👍 from all three and ❤️ from Luis. */
  let message: string;

  const route = (channel: string, id: string, emoji: string, query = '') =>
    `/api/v1/channels/${channel}/messages/${id}/reactions/${encodeURIComponent(emoji)}${query}`;

  const react = async (who: ReturnType<typeof as>, channel: string, id: string, emoji: string) => {
    expect((await who('PUT', `${route(channel, id, emoji)}/@me`)).status).toBe(204);
  };

  const write = async (who: ReturnType<typeof as>, channel: string): Promise<string> => {
    const created = await who('POST', `/api/v1/channels/${channel}/messages`, { content: 'hola' });
    expect(created.status).toBe(201);
    return (created.body as { id: string }).id;
  };

  beforeAll(async () => {
    ana = await createUser();
    ana = { ...ana, username: await register(ana) };
    luis = await createUser();
    bea = await createUser();
    carla = await createUser();
    byAna = as(ana);
    byLuis = as(luis);
    byBea = as(bea);
    byCarla = as(carla);

    // A DM between Ana and Luis (they need to be friends to open it).
    await byLuis('POST', '/api/v1/users/@me/relationships', { username: ana.username });
    await byAna('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'friend' });
    dm = (
      (await byLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
        channelId: string;
      }
    ).channelId;

    const created = (await byAna('POST', '/api/v1/guilds', { name: 'Reacciones' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const hidden = (
      (await byAna('POST', `/api/v1/guilds/${created.id}/channels`, {
        type: 'text',
        name: 'secreto',
      })) as { body: { id: string } }
    ).body.id;
    // The private one: @everyone can't see it.
    await byAna('PUT', `/api/v1/channels/${hidden}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL.toString(),
    });
    guild = { id: created.id, general, hidden };

    const invite = (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    expect((await byBea('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);

    message = await write(byAna, general);
    for (const who of [byAna, byLuis, byBea]) await react(who, general, message, '👍');
    await react(byLuis, general, message, '❤️');
  }, 60_000);

  it('lists whoever reacted with that emoji, by id and without private data', async () => {
    const response = await byBea('GET', route(guild.general, message, '👍'));
    expect(response.status).toBe(200);
    const people = response.body as Reactor[];
    const expected = [ana.id, luis.id, bea.id].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    expect(people.map((p) => p.id)).toEqual(expected);
    for (const person of people) {
      expect(person.email).toBeNull();
      expect(typeof person.displayName).toBe('string');
      expect(person.nickname).toBeNull();
    }
    // Another emoji, another list; one with no reactions, empty.
    const heart = (await byBea('GET', route(guild.general, message, '❤️'))).body as
      Reactor[] | null;
    expect(heart?.map((p) => p.id)).toEqual([luis.id]);
    const nothing = await byBea('GET', route(guild.general, message, '🎉'));
    expect(nothing.status).toBe(200);
    expect(nothing.body).toEqual([]);
  });

  it('in a server it brings each one’s nickname', async () => {
    // There is no route to set a nickname yet: it is set by hand on this server's row.
    await db
      .update(schema.guildMembers)
      .set({ nickname: 'Luisito' })
      .where(
        and(
          eq(schema.guildMembers.guildId, BigInt(guild.id)),
          eq(schema.guildMembers.userId, BigInt(luis.id)),
        ),
      );
    const people = (await byAna('GET', route(guild.general, message, '👍'))).body as Reactor[];
    expect(people.find((p) => p.id === luis.id)?.nickname).toBe('Luisito');
    expect(people.find((p) => p.id === ana.id)?.nickname).toBeNull();
  });

  it('paginates by id with a cursor and respects the cap', async () => {
    const all = ((await byAna('GET', route(guild.general, message, '👍'))).body as Reactor[]).map(
      (p) => p.id,
    );
    const first = (await byAna('GET', route(guild.general, message, '👍', '?limit=2')))
      .body as Reactor[];
    expect(first.map((p) => p.id)).toEqual(all.slice(0, 2));
    const second = (
      await byAna(
        'GET',
        route(guild.general, message, '👍', `?limit=2&after=${first[1]?.id ?? ''}`),
      )
    ).body as Reactor[];
    expect(second.map((p) => p.id)).toEqual(all.slice(2));

    for (const bad of ['?limit=0', '?limit=101', '?limit=dos', '?after=abc']) {
      const response = await byAna('GET', route(guild.general, message, '👍', bad));
      expect(response.status, bad).toBe(400);
    }
    expect((await byAna('GET', route(guild.general, message, '👍', '?limit=100'))).status).toBe(
      200,
    );
    // An emoji that is not an emoji, neither.
    expect((await byAna('GET', route(guild.general, message, 'hola'))).status).toBe(400);
  });

  it('only whoever reads the channel sees it: not a private channel, not an outsider, not someone else’s DM', async () => {
    // Only Ana gets into the private one: Luis can't see it, and the channel "doesn't exist" for him.
    const secret = await write(byAna, guild.hidden);
    await react(byAna, guild.hidden, secret, '👍');
    expect((await byAna('GET', route(guild.hidden, secret, '👍'))).status).toBe(200);
    expect((await byLuis('GET', route(guild.hidden, secret, '👍'))).status).toBe(404);
    // Not even sneaking it in through the URL of a channel he does see.
    const sneaked = await byLuis('GET', route(guild.general, secret, '👍'));
    expect(sneaked.status).toBe(404);
    expect((sneaked.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_MESSAGE);

    // Someone who is not in the server.
    expect((await byCarla('GET', route(guild.general, message, '👍'))).status).toBe(404);

    // Other people's DM: the two inside see it and nobody else.
    const privateBetweenTwo = await write(byLuis, dm);
    await react(byAna, dm, privateBetweenTwo, '😂');
    const inTheDm = (await byLuis('GET', route(dm, privateBetweenTwo, '😂'))).body as Reactor[];
    expect(inTheDm.map((p) => [p.id, p.nickname])).toEqual([[ana.id, null]]);
    expect((await byCarla('GET', route(dm, privateBetweenTwo, '😂'))).status).toBe(404);
    expect((await byBea('GET', route(dm, privateBetweenTwo, '😂'))).status).toBe(404);
  });

  it('a message that is not there or is deleted: 404 as in the neighbouring routes', async () => {
    const madeUp = await byAna('GET', route(guild.general, generate().toString(), '👍'));
    expect(madeUp.status).toBe(404);
    expect((madeUp.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_MESSAGE);

    const deletable = await write(byAna, guild.general);
    await react(byLuis, guild.general, deletable, '👍');
    expect(
      (await byAna('DELETE', `/api/v1/channels/${guild.general}/messages/${deletable}`)).status,
    ).toBe(204);
    const deleted = await byLuis('GET', route(guild.general, deletable, '👍'));
    expect(deleted.status).toBe(404);
    expect((deleted.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_MESSAGE);
  });

  it('a server emoji is found by its id, even if asked for with another name', async () => {
    // The row just as the API leaves it when reacting with one (`name:id`); the emoji itself
    // and who can use it are tested by emojis.test.ts.
    const id = generate().toString();
    await db.insert(schema.reactions).values([
      { messageId: BigInt(message), userId: BigInt(bea.id), emoji: `fiesta:${id}` },
      { messageId: BigInt(message), userId: BigInt(ana.id), emoji: `fiesta:${id}` },
    ]);
    try {
      const expected = [ana.id, bea.id].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      for (const asked of [`fiesta:${id}`, `otro_nombre:${id}`, `a:fiesta:${id}`]) {
        const people = (await byLuis('GET', route(guild.general, message, asked)))
          .body as Reactor[];
        expect(
          people.map((p) => p.id),
          asked,
        ).toEqual(expected);
      }
      // One that is not on the message: empty.
      expect(
        (await byLuis('GET', route(guild.general, message, `fiesta:${generate().toString()}`)))
          .body,
      ).toEqual([]);
    } finally {
      await db
        .delete(schema.reactions)
        .where(
          and(
            eq(schema.reactions.messageId, BigInt(message)),
            eq(schema.reactions.emoji, `fiesta:${id}`),
          ),
        );
    }
  });
});
