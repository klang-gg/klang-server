import { createDatabase, eq, schema, sql as drizzleSql } from '@klang/db';
import { ErrorCode, MessageFlag } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Polls (docs/02, polls), against the real API (the one in `.env`, like
 * search-and-pin.test.ts). What matters is the permission: creating with SEND_MESSAGES,
 * voting and seeing the votes with VIEW_CHANNEL, closing only by whoever created it, and
 * nothing through another channel's URL. And that the count is the real one.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

const VIEW_CHANNEL = 1n << 0n;
const SEND_MESSAGES = 1n << 1n;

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

async function register(user: User): Promise<string> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `e${suffix}`,
      displayName: 'Encuestadora',
      email: `e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return `e${suffix}`;
}

interface Response {
  readonly status: number;
  readonly body: unknown;
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<Response> => {
    // Voting and sending have their bucket (docs/01): if it runs out, wait and retry.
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

interface Poll {
  readonly question: string;
  readonly answers: { id: number; text: string; emoji: string | null }[];
  readonly allowMultiselect: boolean;
  readonly expiresAt: string;
  readonly endedAt: string | null;
  readonly results: { answerId: number; count: number }[];
  readonly voters: number;
  readonly me: number[];
  readonly version: number;
}

interface Message {
  readonly id: string;
  readonly content: string;
  readonly flags: number;
  readonly deletedAt: string | null;
  readonly poll?: Poll | null;
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await as(b)('POST', '/api/v1/users/@me/relationships', { username: a.username });
  await as(a)('PUT', `/api/v1/users/@me/relationships/${b.id}`, { type: 'friend' });
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

const A_POLL = {
  question: '¿Dónde quedamos?',
  answers: [
    { text: 'En el parque', emoji: '🌳' },
    { text: 'En casa de Ana' },
    { text: 'Da igual' },
  ],
  allowMultiselect: false,
  duration: 24,
};

describe('polls', () => {
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let dm: { channelId: string };
  let guild: { id: string; general: string; private: string; readOnly: string };

  /** A new poll by whoever in that channel: its message. */
  const create = async (
    who: ReturnType<typeof as>,
    channel: string,
    poll: object = A_POLL,
  ): Promise<Message> => {
    const created = await who('POST', `/api/v1/channels/${channel}/messages`, {
      content: '',
      poll,
    });
    expect(created.status).toBe(201);
    return created.body as Message;
  };

  /** A message's poll as someone sees it, reading the channel. */
  const read = async (
    who: ReturnType<typeof as>,
    channel: string,
    message: string,
  ): Promise<Poll | null | undefined> => {
    const page = (await who('GET', `/api/v1/channels/${channel}/messages?limit=20`))
      .body as Message[];
    return page.find((m) => m.id === message)?.poll;
  };

  const vote = (
    who: ReturnType<typeof as>,
    channel: string,
    message: string,
    answerIds: number[],
  ) => who('PUT', `/api/v1/channels/${channel}/polls/${message}/answers/@me`, { answerIds });

  beforeAll(async () => {
    ana = await createUser();
    ana = { ...ana, username: await register(ana) };
    luis = await createUser();
    byAna = as(ana);
    byLuis = as(luis);
    await becomeFriends(ana, luis);

    dm = (await byLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
      channelId: string;
    };

    const created = (await byAna('POST', '/api/v1/guilds', { name: 'Votaciones' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const newChannel = async (name: string): Promise<string> =>
      (
        (await byAna('POST', `/api/v1/guilds/${created.id}/channels`, { type: 'text', name }))
          .body as { id: string }
      ).id;
    const privateChannel = await newChannel('secreto');
    const readOnly = await newChannel('anuncios');
    // The private one: @everyone doesn't see it. Announcements: visible, but not writable.
    await byAna('PUT', `/api/v1/channels/${privateChannel}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL.toString(),
    });
    await byAna('PUT', `/api/v1/channels/${readOnly}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: SEND_MESSAGES.toString(),
    });
    guild = { id: created.id, general, private: privateChannel, readOnly };

    const invite = (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  it('is created with its message: no text, with the bit and the answers numbered', async () => {
    const message = await create(byAna, guild.general);
    expect(message.content).toBe('');
    expect(message.flags & MessageFlag.HAS_POLL).not.toBe(0);
    expect(message.poll?.question).toBe('¿Dónde quedamos?');
    expect(message.poll?.answers).toEqual([
      { id: 1, text: 'En el parque', emoji: '🌳' },
      { id: 2, text: 'En casa de Ana', emoji: null },
      { id: 3, text: 'Da igual', emoji: null },
    ]);
    expect(message.poll?.results).toEqual([]);
    expect(message.poll?.voters).toBe(0);
    expect(message.poll?.endedAt).toBeNull();
    // 24 hours, with some leeway for the clock.
    const duration = Date.parse(message.poll?.expiresAt ?? '') - Date.now();
    expect(duration).toBeGreaterThan(23.9 * 3600_000);
    expect(duration).toBeLessThan(24.1 * 3600_000);
  });

  it('is not created malformed, with text or with a duration that does not exist', async () => {
    const attempt = (body: object) =>
      byAna('POST', `/api/v1/channels/${guild.general}/messages`, body);
    expect((await attempt({ content: 'hola', poll: A_POLL })).status).toBe(400);
    expect(
      (await attempt({ content: '', poll: { ...A_POLL, answers: [{ text: 'Solo una' }] } })).status,
    ).toBe(400);
    expect((await attempt({ content: '', poll: { ...A_POLL, duration: 5 } })).status).toBe(400);
    expect(
      (await attempt({ content: '', poll: { ...A_POLL, question: 'a'.repeat(301) } })).status,
    ).toBe(400);
    expect(
      (
        await attempt({
          content: '',
          poll: { ...A_POLL, answers: [{ text: 'una' }, { text: 'otra', emoji: 'hola' }] },
        })
      ).status,
    ).toBe(400);
    // An emoji from a server that doesn't exist (or one she isn't in): it's left without emoji.
    const withCustom = await create(byAna, guild.general, {
      ...A_POLL,
      answers: [{ text: 'una', emoji: 'gato:123456789012345678' }, { text: 'otra' }],
    });
    expect(withCustom.poll?.answers[0]?.emoji).toBeNull();
  });

  it('creating requires SEND_MESSAGES; voting, only seeing the channel', async () => {
    // In announcements Luis sees but doesn't write: he doesn't create, but he votes.
    const withoutPermission = await byLuis('POST', `/api/v1/channels/${guild.readOnly}/messages`, {
      content: '',
      poll: A_POLL,
    });
    expect(withoutPermission.status).toBe(403);
    const inAnnouncements = await create(byAna, guild.readOnly);
    expect((await vote(byLuis, guild.readOnly, inAnnouncements.id, [2])).status).toBe(204);
  });

  it("voting, changing and removing the vote: the count and each person's own", async () => {
    const { id } = await create(byAna, guild.general);

    expect((await vote(byLuis, guild.general, id, [1])).status).toBe(204);
    expect((await vote(byAna, guild.general, id, [1])).status).toBe(204);
    let view = await read(byLuis, guild.general, id);
    expect(view?.results).toEqual([{ answerId: 1, count: 2 }]);
    expect(view?.voters).toBe(2);
    expect(view?.me).toEqual([1]);
    const version = view?.version ?? 0;

    // Two on one that allows one: no.
    const two = await vote(byLuis, guild.general, id, [1, 2]);
    expect(two.status).toBe(400);
    // An answer that doesn't exist: no.
    expect((await vote(byLuis, guild.general, id, [7])).status).toBe(400);

    // He changes his mind.
    expect((await vote(byLuis, guild.general, id, [3])).status).toBe(204);
    view = await read(byAna, guild.general, id);
    expect(view?.results).toEqual([
      { answerId: 1, count: 1 },
      { answerId: 3, count: 1 },
    ]);
    expect(view?.me).toEqual([1]);
    expect(view?.version).toBe(version + 1);

    // The same again changes nothing (not even the version).
    expect((await vote(byLuis, guild.general, id, [3])).status).toBe(204);
    expect((await read(byAna, guild.general, id))?.version).toBe(version + 1);

    // Who voted for 3.
    const voters = await byAna('GET', `/api/v1/channels/${guild.general}/polls/${id}/answers/3`);
    expect(voters.status).toBe(200);
    expect((voters.body as { users: { id: string }[] }).users.map((u) => u.id)).toEqual([luis.id]);
    // An answer that doesn't exist: 400.
    expect(
      (await byAna('GET', `/api/v1/channels/${guild.general}/polls/${id}/answers/9`)).status,
    ).toBe(400);

    // And he removes it.
    expect((await vote(byLuis, guild.general, id, [])).status).toBe(204);
    view = await read(byLuis, guild.general, id);
    expect(view?.results).toEqual([{ answerId: 1, count: 1 }]);
    expect(view?.voters).toBe(1);
    expect(view?.me).toEqual([]);
  });

  it('with several answers, a person counts once', async () => {
    const { id } = await create(byAna, dm.channelId, { ...A_POLL, allowMultiselect: true });
    expect((await vote(byLuis, dm.channelId, id, [1, 3])).status).toBe(204);
    expect((await vote(byAna, dm.channelId, id, [3])).status).toBe(204);
    const view = await read(byLuis, dm.channelId, id);
    expect(view?.results).toEqual([
      { answerId: 1, count: 1 },
      { answerId: 3, count: 2 },
    ]);
    expect(view?.voters).toBe(2);
    expect(view?.me).toEqual([1, 3]);
  });

  it('a channel you cannot see does not exist: no voting nor seeing the votes, not even through another URL', async () => {
    const { id } = await create(byAna, guild.private);
    expect((await vote(byLuis, guild.private, id, [1])).status).toBe(404);
    expect(
      (await byLuis('GET', `/api/v1/channels/${guild.private}/polls/${id}/answers/1`)).status,
    ).toBe(404);
    // The private channel's poll through the general's URL (which Luis does see): no either.
    const sneaked = await vote(byLuis, guild.general, id, [1]);
    expect(sneaked.status).toBe(404);
    expect((sneaked.body as { code: number }).code).toBe(ErrorCode.UNKNOWN_POLL);
    expect(
      (await byLuis('GET', `/api/v1/channels/${guild.general}/polls/${id}/answers/1`)).status,
    ).toBe(404);
    // A normal message is not a poll.
    const normal = (
      await byAna('POST', `/api/v1/channels/${guild.general}/messages`, { content: 'hola' })
    ).body as Message;
    expect((await vote(byLuis, guild.general, normal.id, [1])).status).toBe(404);
  });

  it('only whoever created it closes it early; once closed, no voting', async () => {
    const { id } = await create(byAna, guild.general);
    expect((await vote(byLuis, guild.general, id, [2])).status).toBe(204);

    const close = (who: ReturnType<typeof as>) =>
      who('POST', `/api/v1/channels/${guild.general}/polls/${id}/expire`);
    expect((await close(byLuis)).status).toBe(403);
    expect((await close(byAna)).status).toBe(204);
    // Again: already done.
    expect((await close(byAna)).status).toBe(204);

    const view = await read(byLuis, guild.general, id);
    expect(view?.endedAt).not.toBeNull();
    expect(view?.results).toEqual([{ answerId: 2, count: 1 }]);

    const late = await vote(byLuis, guild.general, id, [1]);
    expect(late.status).toBe(400);
    expect((late.body as { code: number }).code).toBe(ErrorCode.POLL_CLOSED);
    // Nor removing the vote.
    expect((await vote(byLuis, guild.general, id, [])).status).toBe(400);
  });

  it('an expired one accepts no votes and the sweep closes it by itself', async () => {
    const { id } = await create(byAna, guild.general);
    expect((await vote(byLuis, guild.general, id, [1])).status).toBe(204);
    await db
      .update(schema.polls)
      .set({ expiresAt: drizzleSql`now() - interval '1 second'` })
      .where(eq(schema.polls.messageId, BigInt(id)));

    // Even if the sweep hasn't run yet.
    const late = await vote(byAna, guild.general, id, [2]);
    expect(late.status).toBe(400);
    expect((late.body as { code: number }).code).toBe(ErrorCode.POLL_CLOSED);

    // The sweep runs every 5 s.
    let view = await read(byAna, guild.general, id);
    for (let i = 0; i < 30 && view?.endedAt == null; i++) {
      await new Promise((done) => setTimeout(done, 500));
      view = await read(byAna, guild.general, id);
    }
    expect(view?.endedAt).not.toBeNull();
    expect(view?.endedAt).toBe(view?.expiresAt);
    expect(view?.results).toEqual([{ answerId: 1, count: 1 }]);
  }, 30_000);

  it('is not edited, and deleting it takes the poll and its votes with it', async () => {
    const { id } = await create(byAna, guild.general);
    expect((await vote(byLuis, guild.general, id, [1])).status).toBe(204);

    const edit = await byAna('PATCH', `/api/v1/channels/${guild.general}/messages/${id}`, {
      content: 'otra cosa',
    });
    expect(edit.status).toBe(400);
    expect((edit.body as { code: number }).code).toBe(ErrorCode.POLL_NOT_EDITABLE);
    // Luis, who isn't the author: 403 as always.
    expect(
      (
        await byLuis('PATCH', `/api/v1/channels/${guild.general}/messages/${id}`, {
          content: 'mía',
        })
      ).status,
    ).toBe(403);

    expect((await byAna('DELETE', `/api/v1/channels/${guild.general}/messages/${id}`)).status).toBe(
      204,
    );
    const tombstone = (
      (await byLuis('GET', `/api/v1/channels/${guild.general}/messages?limit=20`)).body as Message[]
    ).find((m) => m.id === id);
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone?.poll ?? null).toBeNull();
    expect((await vote(byLuis, guild.general, id, [1])).status).toBe(404);

    const votes = await db
      .select()
      .from(schema.pollVotes)
      .where(eq(schema.pollVotes.messageId, BigInt(id)));
    expect(votes).toHaveLength(0);
  });
});
