import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * "Mark as unread" from a message (docs/02 `read_states`, docs/03 `MESSAGE_ACK`), against the
 * real API (the one in `.env`): the pointer goes back to just before the message, the counter
 * is recomputed with the rules it was counted with, your sessions learn it with a `manual`
 * ack, and reading again moves it forward as always. In a server, a DM and a group.
 *
 * Only touches what these tests create: their people, their server and their conversations.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function createUser(): Promise<User> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `mu${suffix}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: 'Lectora',
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await claim.json()) as { id: string };
  return { cookie, id: me.id, username };
}

function as(user: User) {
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

/** What arrives on a person's Valkey channel: what the gateway hands out to their sessions. */
async function listen(userId: string) {
  const listener = valkey.duplicate();
  const received: { event: string; data: Record<string, unknown> }[] = [];
  listener.on('message', (_channel: string, message: string) => {
    received.push(JSON.parse(message) as (typeof received)[number]);
  });
  await listener.subscribe(`user:${userId}`);
  return {
    acks: () => received.filter((r) => r.event === GatewayEvent.MESSAGE_ACK),
    close: () => listener.quit(),
  };
}

async function until<T>(read: () => Promise<T | null | undefined> | T | null | undefined) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function clearRateLimits(): Promise<void> {
  for (const pattern of [
    'rl:message:*',
    'rl:guild-create*',
    'rl:invite*',
    'rl:mark-unread*',
    'rl:dm-create*',
    'rl:friend-request*',
    'rl:mute*',
  ]) {
    let cursor = '0';
    do {
      const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await valkey.del(...keys);
    } while (cursor !== '0');
  }
}

async function rowOf(userId: string, channelId: string) {
  const [row] = await db
    .select({
      lastReadMessageId: schema.readStates.lastReadMessageId,
      mentionCount: schema.readStates.mentionCount,
    })
    .from(schema.readStates)
    .where(
      and(
        eq(schema.readStates.userId, BigInt(userId)),
        eq(schema.readStates.channelId, BigInt(channelId)),
      ),
    )
    .limit(1);
  return row
    ? {
        mentionCount: row.mentionCount,
        lastReadMessageId: row.lastReadMessageId?.toString() ?? null,
      }
    : null;
}

describe('mark as unread', () => {
  let ana: User;
  let luis: User;
  let marta: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let byMarta: ReturnType<typeof as>;
  let guild: string;
  let channel: string;

  /** Writes and returns the message's id. */
  const write = async (by: ReturnType<typeof as>, channelId: string, content: string) => {
    const sent = await by('POST', `/api/v1/channels/${channelId}/messages`, { content });
    expect(sent.status).toBeLessThan(300);
    return String(sent.body?.['id']);
  };

  beforeAll(async () => {
    [ana, luis, marta] = await Promise.all([createUser(), createUser(), createUser()]);
    byAna = as(ana);
    byLuis = as(luis);
    byMarta = as(marta);
    await clearRateLimits();
    const created = await byAna('POST', '/api/v1/guilds', { name: 'No leídos' });
    expect(created.status).toBe(201);
    const body = created.body as { id: string; channels: { id: string; type: string }[] };
    guild = body.id;
    channel = body.channels.find((c) => c.type === 'text')?.id ?? '';
    const { code } = (await byAna('POST', `/api/v1/channels/${channel}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBeLessThan(300);
  }, 30_000);

  beforeEach(async () => {
    await clearRateLimits();
  });

  afterAll(async () => {
    await byAna('DELETE', `/api/v1/guilds/${guild}`);
  });

  it('in a server: the pointer goes back, only mentions count, and your sessions learn it', async () => {
    const first = await write(byAna, channel, 'sin mención');
    await write(byAna, channel, `<@${luis.id}> mira esto`);
    await write(byAna, channel, '@everyone reunión');
    await write(byLuis, channel, `lo mío, con <@${luis.id}>`);
    const last = await write(byAna, channel, 'otro sin mención');
    // Luis reads everything first.
    expect(
      (await byLuis('PUT', `/api/v1/channels/${channel}/read-state`, { messageId: last })).status,
    ).toBe(204);
    await until(async () => ((await rowOf(luis.id, channel))?.mentionCount === 0 ? true : null));

    const listening = await listen(luis.id);
    try {
      const marked = await byLuis('POST', `/api/v1/channels/${channel}/messages/${first}/unread`);
      expect(marked.status).toBe(200);
      const pointer = (BigInt(first) - 1n).toString();
      // His name and @everyone; not the one without a mention nor his own.
      expect(marked.body).toEqual({ channelId: channel, messageId: pointer, mentionCount: 2 });

      // Postgres first: when the event arrives, the row is already there.
      const [event] = await until(() => (listening.acks().length > 0 ? listening.acks() : null));
      expect(event?.data).toEqual({
        channelId: channel,
        messageId: pointer,
        mentionCount: 2,
        manual: true,
      });
      expect(await rowOf(luis.id, channel)).toMatchObject({
        lastReadMessageId: pointer,
        mentionCount: 2,
      });
    } finally {
      await listening.close();
    }

    // Reading again moves it forward as always and clears the counter.
    expect(
      (await byLuis('PUT', `/api/v1/channels/${channel}/read-state`, { messageId: last })).status,
    ).toBe(204);
    expect(await rowOf(luis.id, channel)).toMatchObject({
      lastReadMessageId: last,
      mentionCount: 0,
    });
  });

  it('with the server muted, @everyone stops counting; his name does not', async () => {
    const first = await write(byAna, channel, `<@${luis.id}> hola`);
    await write(byAna, channel, '@everyone hola');
    expect(
      (
        await byLuis('PUT', `/api/v1/users/@me/guilds/${guild}/mute`, {
          durationSeconds: 3600,
        })
      ).status,
    ).toBe(200);
    try {
      const marked = await byLuis('POST', `/api/v1/channels/${channel}/messages/${first}/unread`);
      expect(marked.body?.['mentionCount']).toBe(1);
    } finally {
      await byLuis('DELETE', `/api/v1/users/@me/guilds/${guild}/mute`);
    }
  });

  it('with its category muted (0.0.24), the same', async () => {
    const create = async (body: object) =>
      String((await byAna('POST', `/api/v1/guilds/${guild}/channels`, body)).body?.['id']);
    const category = await create({ type: 'category', name: 'Silenciada' });
    const inside = await create({ type: 'text', name: 'dentro', parentId: category });
    const first = await write(byAna, inside, `<@${luis.id}> hola`);
    await write(byAna, inside, '@everyone hola');
    expect(
      (
        await byLuis('PUT', `/api/v1/users/@me/channels/${category}/mute`, {
          durationSeconds: 3600,
        })
      ).status,
    ).toBe(200);
    try {
      const marked = await byLuis('POST', `/api/v1/channels/${inside}/messages/${first}/unread`);
      expect(marked.body?.['mentionCount']).toBe(1);
    } finally {
      await byLuis('DELETE', `/api/v1/users/@me/channels/${category}/mute`);
    }
    // Without the mute, @everyone counts again.
    const again = await byLuis('POST', `/api/v1/channels/${inside}/messages/${first}/unread`);
    expect(again.body?.['mentionCount']).toBe(2);
  });

  it('marking unread your own last message leaves the channel unread from it, at zero', async () => {
    const mine = await write(byLuis, channel, 'lo último es mío');
    const marked = await byLuis('POST', `/api/v1/channels/${channel}/messages/${mine}/unread`);
    expect(marked.status).toBe(200);
    expect(marked.body?.['mentionCount']).toBe(0);
    expect((await rowOf(luis.id, channel))?.lastReadMessageId).toBe((BigInt(mine) - 1n).toString());
  });

  it('in a DM every message from the other counts; in a group too, without system notices', async () => {
    await byAna('POST', '/api/v1/users/@me/relationships', { username: marta.username });
    await byMarta('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const dm = await byAna('POST', '/api/v1/users/@me/channels', { recipientIds: [marta.id] });
    expect(dm.status).toBeLessThan(300);
    const dmChannel = String(dm.body?.['channelId']);
    const first = await write(byMarta, dmChannel, 'uno');
    await write(byMarta, dmChannel, 'dos');
    await write(byAna, dmChannel, 'mío');
    await write(byMarta, dmChannel, 'tres');

    const marked = await byAna('POST', `/api/v1/channels/${dmChannel}/messages/${first}/unread`);
    expect(marked.status).toBe(200);
    expect(marked.body?.['mentionCount']).toBe(3);

    // A group: Ana, Marta and Luis (Luis befriends Ana for it).
    await byAna('POST', '/api/v1/users/@me/relationships', { username: luis.username });
    await byLuis('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const group = await byAna('POST', '/api/v1/users/@me/channels', {
      recipientIds: [marta.id, luis.id],
    });
    expect(group.status).toBeLessThan(300);
    const groupChannel = String(group.body?.['channelId']);
    const firstInGroup = await write(byMarta, groupChannel, 'hola grupo');
    await write(byLuis, groupChannel, 'hola');
    const inGroup = await byAna(
      'POST',
      `/api/v1/channels/${groupChannel}/messages/${firstInGroup}/unread`,
    );
    expect(inGroup.body?.['mentionCount']).toBe(2);
  });

  it('only in what you see, and only a message of that channel', async () => {
    const message = await write(byAna, channel, 'algo');
    const listening = await listen(marta.id);
    try {
      // Marta is not in the server: as if it didn't exist.
      expect(
        (await byMarta('POST', `/api/v1/channels/${channel}/messages/${message}/unread`)).status,
      ).toBe(404);
      await wait(200);
      expect(listening.acks()).toEqual([]);
    } finally {
      await listening.close();
    }
    // A message that isn't from that channel, or doesn't exist.
    const other = await byAna('POST', `/api/v1/guilds/${guild}/channels`, {
      name: 'otro',
      type: 'text',
    });
    const otherChannel = String(other.body?.['id']);
    expect(
      (await byLuis('POST', `/api/v1/channels/${otherChannel}/messages/${message}/unread`)).status,
    ).toBe(404);
    expect((await byLuis('POST', `/api/v1/channels/${channel}/messages/12345/unread`)).status).toBe(
      404,
    );
    // A bad id is validated at the edge.
    expect((await byLuis('POST', `/api/v1/channels/${channel}/messages/abc/unread`)).status).toBe(
      400,
    );
  });

  it('has its own rate limit, per person', async () => {
    const message = await write(byAna, channel, 'una y otra vez');
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push(
        (await byLuis('POST', `/api/v1/channels/${channel}/messages/${message}/unread`)).status,
      );
    }
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});
