import { and, createDatabase, eq, schema } from '@klang/db';
import { ErrorCode, type PublicUser } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Friend and DM privacy of Klang 0.0.28 (docs/02, "Perfil y privacidad"; docs/07, R1-R3), against
 * the real API (the one in the `.env`):
 *
 * - R1, "Who can send you friend requests": each value, with a block, and answering a request
 *   the other already sent.
 * - R3, "Allow direct messages from server members" per server, with each "Who can send you
 *   direct messages" value, and Q1 (with "Everyone" and the requests off, a DM whose only link
 *   is such a server goes to Requests).
 * - R2, message requests: a new DM from a stranger is born in the receiver's requests; it adds
 *   no unread and no bell notification; accepting, replying, becoming friends and blocking take it
 *   out; the sender sees nothing different; existing DMs and friends are unaffected; and sending
 *   costs no query more.
 *
 * Needs the infrastructure and the API running. It only creates its own people and conversations.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

async function createUser(name: string): Promise<User> {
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
  const username = `q${suffix}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

async function request(user: User, method: string, path: string, body?: unknown) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers:
        body === undefined
          ? { ...WEB, cookie: user.cookie }
          : { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // The limits of docs/01 aren't what's tested here.
    if (response.status === 429 && attempt < 20) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    return {
      status: response.status,
      timing: response.headers.get('server-timing') ?? '',
      body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
    };
  }
}

const queriesIn = (timing: string): number =>
  Number(/db;desc="(\d+) queries"/.exec(timing)?.[1] ?? Number.NaN);

const openDm = (from: User, to: User) =>
  request(from, 'POST', '/api/v1/users/@me/channels', { recipientIds: [to.id] });

const write = (from: User, channelId: string, content: string) =>
  request(from, 'POST', `/api/v1/channels/${channelId}/messages`, { content, nonce: content });

const settings = (user: User, body: Record<string, unknown>) =>
  request(user, 'PATCH', '/api/v1/users/@me/settings', body);

const askFriendship = (from: User, to: User) =>
  request(from, 'POST', '/api/v1/users/@me/relationships', { username: to.username });

async function becomeFriends(a: User, b: User): Promise<void> {
  await askFriendship(a, b);
  await request(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, { type: 'friend' });
}

/** A server owned by `owner` with `members` inside: its id and an invite to it. */
async function serverWith(
  owner: User,
  members: readonly User[],
): Promise<{ guildId: string; code: string }> {
  const server = await request(owner, 'POST', '/api/v1/guilds', { name: 'Privacidad' });
  const guildId = server.body?.['id'] as string;
  const channel = (server.body as { channels: { id: string }[] }).channels[0]?.id ?? '';
  const invite = await request(owner, 'POST', `/api/v1/channels/${channel}/invites`, {});
  const code = invite.body?.['code'] as string;
  for (const member of members) {
    expect((await request(member, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);
  }
  return { guildId, code };
}

const allowDms = (user: User, guildId: string, allow: boolean) =>
  request(user, 'PUT', `/api/v1/users/@me/guilds/${guildId}/privacy`, { allowDms: allow });

/** The receiver's row in a DM: since when it's in their requests. */
async function requestSinceOf(guildId: string, user: User): Promise<Date | null> {
  const [row] = await db
    .select({ requestSince: schema.guildMembers.requestSince })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(user.id)),
      ),
    )
    .limit(1);
  return row?.requestSince ?? null;
}

async function mentionCountOf(user: User, channelId: string): Promise<number> {
  const [row] = await db
    .select({ count: schema.readStates.mentionCount })
    .from(schema.readStates)
    .where(
      and(
        eq(schema.readStates.userId, BigInt(user.id)),
        eq(schema.readStates.channelId, BigInt(channelId)),
      ),
    )
    .limit(1);
  return row?.count ?? 0;
}

async function bellOf(user: User, channelId: string): Promise<number> {
  const rows = await db
    .select({ id: schema.notifications.id })
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, BigInt(user.id)),
        eq(schema.notifications.channelId, BigInt(channelId)),
      ),
    )
    .limit(10);
  return rows.length;
}

/** The unread counters and the bell are written after responding: a moment to let them land. */
const settle = () => new Promise((done) => setTimeout(done, 600));

describe('R1: who can send you friend requests', () => {
  let ana: User;
  let luis: User;
  let marta: User;
  let pepa: User;

  beforeAll(async () => {
    [ana, luis, marta, pepa] = await Promise.all([
      createUser('Ana'),
      createUser('Luis'),
      createUser('Marta'),
      createUser('Pepa'),
    ]);
  }, 60_000);

  it('by default it is "Everyone", and only the four values are valid', async () => {
    const current = await request(ana, 'GET', '/api/v1/users/@me/settings');
    expect(current.body?.['friendRequestsFrom']).toBe('everyone');
    expect((await settings(ana, { friendRequestsFrom: 'friends' })).status).toBe(400);
  });

  it('"Nobody": nobody can (4100); the pending ones stay; answering one of theirs is allowed', async () => {
    // Luis asked before Ana closed it: his request stays pending.
    expect((await askFriendship(luis, ana)).status).toBe(200);
    await settings(ana, { friendRequestsFrom: 'nobody' });
    try {
      const refused = await askFriendship(marta, ana);
      expect(refused.status).toBe(403);
      expect(refused.body?.['code']).toBe(ErrorCode.FRIEND_REQUESTS_CLOSED);

      const pending = await request(ana, 'GET', '/api/v1/users/@me/relationships');
      const fromLuis = (pending.body as unknown as { user: { id: string }; type: string }[]).find(
        (item) => item.user.id === luis.id,
      );
      expect(fromLuis?.type).toBe('pending_incoming');

      // Ana accepts Luis's by asking him back (crossing): her own setting doesn't stop her.
      expect((await askFriendship(ana, luis)).status).toBe(200);
      const after = await request(ana, 'GET', '/api/v1/users/@me/relationships');
      expect(
        (after.body as unknown as { user: { id: string }; type: string }[]).find(
          (item) => item.user.id === luis.id,
        )?.type,
      ).toBe('friend');
    } finally {
      await settings(ana, { friendRequestsFrom: 'everyone' });
    }
  });

  it('answering a request the other sent works even with their "Nobody"', async () => {
    const [eva, teo] = await Promise.all([createUser('Eva'), createUser('Teo')]);
    expect((await askFriendship(eva, teo)).status).toBe(200);
    // Eva closes hers afterwards: Teo can still answer hers (by accepting or by asking back).
    await settings(eva, { friendRequestsFrom: 'nobody' });
    expect((await askFriendship(teo, eva)).status).toBe(200);
  }, 30_000);

  it('"Friends of friends": only with a friend in common (4101)', async () => {
    // Marta and Pepa: friends. Pepa and Ana: friends. Luis: none in common with Marta.
    await becomeFriends(marta, pepa);
    await becomeFriends(pepa, ana);
    await settings(marta, { friendRequestsFrom: 'friends_of_friends' });
    try {
      const stranger = await askFriendship(luis, marta);
      expect(stranger.status).toBe(403);
      expect(stranger.body?.['code']).toBe(ErrorCode.FRIEND_REQUESTS_FRIENDS_OF_FRIENDS);

      expect((await askFriendship(ana, marta)).status).toBe(200);
    } finally {
      await settings(marta, { friendRequestsFrom: 'everyone' });
    }
  }, 30_000);

  it('"People you share a server with": only with a server, and not one with DMs off (4102)', async () => {
    const [owner, asker, target] = await Promise.all([
      createUser('Dueña'),
      createUser('Pide'),
      createUser('Recibe'),
    ]);
    await settings(target, { friendRequestsFrom: 'mutual_servers' });

    const none = await askFriendship(asker, target);
    expect(none.status).toBe(403);
    expect(none.body?.['code']).toBe(ErrorCode.FRIEND_REQUESTS_MUTUAL_SERVERS);

    const { guildId } = await serverWith(owner, [asker, target]);
    // R3: with DMs off in their only shared server, it doesn't count.
    expect((await allowDms(target, guildId, false)).status).toBe(200);
    const off = await askFriendship(asker, target);
    expect(off.body?.['code']).toBe(ErrorCode.FRIEND_REQUESTS_MUTUAL_SERVERS);

    expect((await allowDms(target, guildId, true)).status).toBe(200);
    expect((await askFriendship(asker, target)).status).toBe(200);
  }, 60_000);

  it('a block answers like a name that does not exist, before the setting', async () => {
    const [blocker, blocked] = await Promise.all([createUser('Bloquea'), createUser('Bloqueado')]);
    await settings(blocker, { friendRequestsFrom: 'nobody' });
    await request(blocker, 'PUT', `/api/v1/users/@me/relationships/${blocked.id}`, {
      type: 'blocked',
    });
    const asked = await askFriendship(blocked, blocker);
    expect(asked.status).toBe(404);
    expect(asked.body?.['code']).toBe(ErrorCode.UNKNOWN_USER);
  }, 30_000);
});

describe('R3: direct messages per server', () => {
  let owner: User;
  let sender: User;
  let receiver: User;
  let guildId: string;
  let code: string;

  beforeAll(async () => {
    [owner, sender, receiver] = await Promise.all([
      createUser('Dueña'),
      createUser('Escribe'),
      createUser('Recibe'),
    ]);
    ({ guildId, code } = await serverWith(owner, [sender, receiver]));
  }, 60_000);

  it('only for your own row in a server, validated', async () => {
    expect((await allowDms(sender, '1', false)).status).toBe(404);
    expect(
      (
        await request(receiver, 'PUT', `/api/v1/users/@me/guilds/${guildId}/privacy`, {
          allowDms: false,
          extra: true,
        })
      ).status,
    ).toBe(400);
    // A DM isn't a server.
    const [x, y] = await Promise.all([createUser('X'), createUser('Y')]);
    const dm = await openDm(x, y);
    expect((await allowDms(x, dm.body?.['guildId'] as string, false)).status).toBe(404);
  }, 30_000);

  it('with "People you share a server with": off, that server does not count (4009)', async () => {
    await settings(receiver, { directMessagesFrom: 'mutual_servers', messageRequests: false });
    try {
      expect((await allowDms(receiver, guildId, false)).body?.['allowDms']).toBe(false);
      const refused = await openDm(sender, receiver);
      expect(refused.status).toBe(403);
      expect(refused.body?.['code']).toBe(ErrorCode.NO_MUTUAL_SERVER);

      await allowDms(receiver, guildId, true);
      const opened = await openDm(sender, receiver);
      expect(opened.status).toBe(200);
      const channelId = opened.body?.['channelId'] as string;
      expect((await write(sender, channelId, 'por el servidor')).status).toBe(201);

      // Turning it off again cuts the DM that exists (the receiver never replied), at once.
      await allowDms(receiver, guildId, false);
      const cut = await write(sender, channelId, 'sigo');
      expect(cut.status).toBe(403);
      expect(cut.body?.['code']).toBe(ErrorCode.NO_MUTUAL_SERVER);
    } finally {
      await allowDms(receiver, guildId, true);
      await settings(receiver, { directMessagesFrom: 'everyone', messageRequests: true });
    }
  }, 30_000);

  it('with "Friends only", the server never mattered: refused either way (4003)', async () => {
    const other = await createUser('Otra');
    await request(other, 'POST', `/api/v1/invites/${code}`);
    await settings(receiver, { directMessagesFrom: 'friends' });
    try {
      for (const allow of [true, false]) {
        await allowDms(receiver, guildId, allow);
        const refused = await openDm(other, receiver);
        expect(refused.body?.['code']).toBe(ErrorCode.NOT_FRIENDS);
      }
    } finally {
      await allowDms(receiver, guildId, true);
      await settings(receiver, { directMessagesFrom: 'everyone' });
    }
  }, 30_000);

  it('Q1: with "Everyone" and the requests off, a DM whose only link is a server with DMs off goes to Requests', async () => {
    const [a, b, c] = await Promise.all([createUser('A'), createUser('B'), createUser('C')]);
    for (const person of [a, b, c]) await request(person, 'POST', `/api/v1/invites/${code}`);
    await settings(receiver, { messageRequests: false });
    try {
      // On: the DM goes to the list (requests off).
      const allowed = await openDm(a, receiver);
      expect(allowed.status).toBe(200);
      expect(await requestSinceOf(allowed.body?.['guildId'] as string, receiver)).toBeNull();

      // Off: it can be opened ("Everyone"), but it goes to Requests.
      await allowDms(receiver, guildId, false);
      const refusing = await openDm(b, receiver);
      expect(refusing.status).toBe(200);
      expect(await requestSinceOf(refusing.body?.['guildId'] as string, receiver)).not.toBeNull();

      // Someone with another server in common where DMs are allowed: to the list.
      const second = await serverWith(c, [receiver]);
      expect(second.guildId).not.toBe(guildId);
      const both = await openDm(c, receiver);
      expect(await requestSinceOf(both.body?.['guildId'] as string, receiver)).toBeNull();

      // And someone with no server at all, with "Everyone" and requests off: to the list.
      const nobody = await createUser('Nadie');
      const plain = await openDm(nobody, receiver);
      expect(await requestSinceOf(plain.body?.['guildId'] as string, receiver)).toBeNull();
    } finally {
      await allowDms(receiver, guildId, true);
      await settings(receiver, { messageRequests: true });
    }
  }, 60_000);
});

describe('R2: message requests', () => {
  it('a new DM from a stranger is born in the receiver’s requests, and the sender sees nothing', async () => {
    const [stranger, receiver] = await Promise.all([createUser('Extraño'), createUser('Recibe')]);
    const dm = await openDm(stranger, receiver);
    expect(dm.status).toBe(200);
    // The sender's copy carries no `requestSince`: it's only the receiver's.
    expect(dm.body).not.toHaveProperty('requestSince');
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    expect(await requestSinceOf(guildId, receiver)).not.toBeNull();
    expect(await requestSinceOf(guildId, stranger)).toBeNull();

    // Writing works the same for the sender: 201, the message as always.
    const sent = await write(stranger, channelId, 'hola, ¿me conoces?');
    expect(sent.status).toBe(201);
    expect(sent.body).not.toHaveProperty('requestSince');

    // No unread counter and no bell for the receiver, even with a mention.
    await write(stranger, channelId, `<@${receiver.id}> ¿estás?`);
    await settle();
    expect(await mentionCountOf(receiver, channelId)).toBe(0);
    expect(await bellOf(receiver, channelId)).toBe(0);

    // The receiver still reads it (it's theirs, in another tab).
    const read = await request(receiver, 'GET', `/api/v1/channels/${channelId}/messages`);
    expect(read.status).toBe(200);
    // Opening it again from the sender changes nothing for the receiver.
    await openDm(stranger, receiver);
    expect(await requestSinceOf(guildId, receiver)).not.toBeNull();
  }, 30_000);

  it('accepting takes it out (only yours, only a DM of yours), and then it counts', async () => {
    const [stranger, receiver, other] = await Promise.all([
      createUser('Extraño'),
      createUser('Recibe'),
      createUser('Otro'),
    ]);
    const dm = await openDm(stranger, receiver);
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    await write(stranger, channelId, 'primero');

    // Someone else's DM, or a guild that doesn't exist: 404.
    expect(
      (await request(other, 'DELETE', `/api/v1/users/@me/guilds/${guildId}/message-request`))
        .status,
    ).toBe(404);
    expect(
      (await request(receiver, 'DELETE', '/api/v1/users/@me/guilds/1/message-request')).status,
    ).toBe(404);

    const accepted = await request(
      receiver,
      'DELETE',
      `/api/v1/users/@me/guilds/${guildId}/message-request`,
    );
    expect(accepted.status).toBe(204);
    expect(await requestSinceOf(guildId, receiver)).toBeNull();
    // Twice: the same, without anything left to do.
    expect(
      (await request(receiver, 'DELETE', `/api/v1/users/@me/guilds/${guildId}/message-request`))
        .status,
    ).toBe(204);

    await write(stranger, channelId, 'segundo');
    await settle();
    expect(await mentionCountOf(receiver, channelId)).toBe(1);
  }, 30_000);

  it('replying accepts it', async () => {
    const [stranger, receiver] = await Promise.all([createUser('Extraño'), createUser('Recibe')]);
    const dm = await openDm(stranger, receiver);
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    await write(stranger, channelId, 'hola');
    // The receiver reads it first (the access is cached with the request in it).
    await request(receiver, 'GET', `/api/v1/channels/${channelId}/messages`);

    expect((await write(receiver, channelId, 'hola, sí')).status).toBe(201);
    expect(await requestSinceOf(guildId, receiver)).toBeNull();

    await write(stranger, channelId, 'genial');
    await settle();
    expect(await mentionCountOf(receiver, channelId)).toBe(1);
  }, 30_000);

  it('blocking closes it for the receiver; ignoring (closing) keeps it a request', async () => {
    const [stranger, receiver, spammer] = await Promise.all([
      createUser('Extraño'),
      createUser('Recibe'),
      createUser('Insiste'),
    ]);
    const dm = await openDm(stranger, receiver);
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    await write(stranger, channelId, 'hola');

    await request(receiver, 'PUT', `/api/v1/users/@me/relationships/${stranger.id}`, {
      type: 'blocked',
    });
    const [row] = await db
      .select({ closedAt: schema.guildMembers.closedAt })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, BigInt(guildId)),
          eq(schema.guildMembers.userId, BigInt(receiver.id)),
        ),
      )
      .limit(1);
    expect(row?.closedAt).not.toBeNull();
    // The other one notices nothing different from any block: 4002, as always.
    expect((await write(stranger, channelId, '¿hola?')).body?.['code']).toBe(
      ErrorCode.BLOCKED_BY_USER,
    );

    // Ignoring is closing it: it leaves, and a new message brings it back to Requests.
    const other = await openDm(spammer, receiver);
    const otherGuild = other.body?.['guildId'] as string;
    const otherChannel = other.body?.['channelId'] as string;
    await write(spammer, otherChannel, 'compra');
    expect((await request(receiver, 'DELETE', `/api/v1/channels/${otherChannel}`)).status).toBe(
      204,
    );
    await write(spammer, otherChannel, 'compra ya');
    expect(await requestSinceOf(otherGuild, receiver)).not.toBeNull();
    await settle();
    expect(await mentionCountOf(receiver, otherChannel)).toBe(0);
  }, 30_000);

  it('becoming friends takes it out of the requests', async () => {
    const [stranger, receiver] = await Promise.all([createUser('Extraño'), createUser('Recibe')]);
    const dm = await openDm(stranger, receiver);
    const guildId = dm.body?.['guildId'] as string;
    await write(stranger, dm.body?.['channelId'] as string, 'hola');
    await becomeFriends(stranger, receiver);
    expect(await requestSinceOf(guildId, receiver)).toBeNull();
  }, 30_000);

  it('friends, the setting off, existing DMs and opening it yourself: not a request', async () => {
    const [a, b, c, d] = await Promise.all([
      createUser('A'),
      createUser('B'),
      createUser('C'),
      createUser('D'),
    ]);
    // Friends: never.
    await becomeFriends(a, b);
    const friends = await openDm(a, b);
    expect(await requestSinceOf(friends.body?.['guildId'] as string, b)).toBeNull();

    // With "Message requests" off: to the list (Q4: it can be turned off).
    await settings(c, { messageRequests: false });
    const off = await openDm(a, c);
    expect(await requestSinceOf(off.body?.['guildId'] as string, c)).toBeNull();
    // Turning it back on doesn't move the ones that exist (Q4: only new DMs).
    await settings(c, { messageRequests: true });
    await write(a, off.body?.['channelId'] as string, 'ya existía');
    expect(await requestSinceOf(off.body?.['guildId'] as string, c)).toBeNull();

    // An empty one in your requests (they opened it and never wrote): opening it yourself
    // takes it out, you're starting the conversation.
    const empty = await openDm(a, d);
    const emptyGuild = empty.body?.['guildId'] as string;
    expect(await requestSinceOf(emptyGuild, d)).not.toBeNull();
    const mine = await openDm(d, a);
    expect(mine.body).not.toHaveProperty('requestSince');
    expect(await requestSinceOf(emptyGuild, d)).toBeNull();
  }, 60_000);

  it('opening one in your requests that has messages tells you so (it stays)', async () => {
    const [stranger, receiver] = await Promise.all([createUser('Extraño'), createUser('Recibe')]);
    const dm = await openDm(stranger, receiver);
    await write(stranger, dm.body?.['channelId'] as string, 'hola');
    const opened = await openDm(receiver, stranger);
    expect(typeof opened.body?.['requestSince']).toBe('string');
    expect(await requestSinceOf(dm.body?.['guildId'] as string, receiver)).not.toBeNull();
  }, 30_000);

  it('sending costs no query more: in a request, as in any DM', async () => {
    const [x, y, z] = await Promise.all([createUser('X'), createUser('Y'), createUser('Z')]);
    // The same path with and without a request in the way: Z has them off.
    await settings(z, { messageRequests: false });
    const request1 = await openDm(x, y);
    const plain = await openDm(x, z);
    expect(await requestSinceOf(request1.body?.['guildId'] as string, y)).not.toBeNull();
    expect(await requestSinceOf(plain.body?.['guildId'] as string, z)).toBeNull();

    const inRequest = request1.body?.['channelId'] as string;
    const inList = plain.body?.['channelId'] as string;
    // The first ones resolve the access (and warm up the cache); the second ones, from memory.
    const firstRequest = await write(x, inRequest, 'uno');
    const firstPlain = await write(x, inList, 'uno');
    expect(queriesIn(firstRequest.timing)).toBe(queriesIn(firstPlain.timing));
    const secondRequest = await write(x, inRequest, 'dos');
    const secondPlain = await write(x, inList, 'dos');
    expect(queriesIn(secondRequest.timing)).toBe(queriesIn(secondPlain.timing));
    // The session (two), the author and the INSERT (docs/01).
    expect(queriesIn(secondRequest.timing)).toBeLessThanOrEqual(4);
  }, 30_000);
});
