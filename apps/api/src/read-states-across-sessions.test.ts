import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Reading in one session is told to the same person's other sessions (`MESSAGE_ACK`, docs/03,
 * multiple sessions), against the real API (the one in `.env`): marking a
 * channel read publishes `{ channelId, messageId }` on the reader's Valkey channel, and only on
 * theirs; what they can't read publishes nothing.
 *
 * Only touches what these tests create: their people and their server.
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
  const username = `lv${suffix}`;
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
    bulk: () => received.filter((r) => r.event === GatewayEvent.MESSAGE_ACK_BULK),
    close: () => listener.quit(),
  };
}

async function until<T>(read: () => Promise<T | null | undefined> | T | null | undefined) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A while for whatever shouldn't arrive to arrive. */
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function clearRateLimits(): Promise<void> {
  for (const pattern of ['rl:message:*', 'rl:guild-create*', 'rl:invite*']) {
    let cursor = '0';
    do {
      const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await valkey.del(...keys);
    } while (cursor !== '0');
  }
}

describe('reading in several sessions (MESSAGE_ACK)', () => {
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let guild: string;
  let channel: string;

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    byAna = as(ana);
    byLuis = as(luis);
    await clearRateLimits();
    const created = await byAna('POST', '/api/v1/guilds', { name: 'Leídos' });
    expect(created.status).toBe(201);
    const body = created.body as { id: string; channels: { id: string; type: string }[] };
    guild = body.id;
    const text = body.channels.find((c) => c.type === 'text');
    if (!text) throw new Error('The new server has no text channel.');
    channel = text.id;
  }, 30_000);

  beforeEach(async () => {
    await clearRateLimits();
  });

  afterAll(async () => {
    await byAna('DELETE', `/api/v1/guilds/${guild}`);
  });

  it('marking read publishes { channelId, messageId } to your sessions, after storing it', async () => {
    const sent = await byAna('POST', `/api/v1/channels/${channel}/messages`, { content: 'hola' });
    expect(sent.status).toBeLessThan(300);
    const messageId = String(sent.body?.['id']);

    const listening = await listen(ana.id);
    try {
      expect(
        (await byAna('PUT', `/api/v1/channels/${channel}/read-state`, { messageId })).status,
      ).toBe(204);
      const [event] = await until(() => (listening.acks().length > 0 ? listening.acks() : null));
      // Just what is needed: neither the server nor the counter (reading always leaves it at zero).
      expect(event?.data).toEqual({ channelId: channel, messageId });

      // Postgres first: when the event arrives, the row is already there.
      const [row] = await db
        .select({
          lastReadMessageId: schema.readStates.lastReadMessageId,
          mentionCount: schema.readStates.mentionCount,
        })
        .from(schema.readStates)
        .where(
          and(
            eq(schema.readStates.userId, BigInt(ana.id)),
            eq(schema.readStates.channelId, BigInt(channel)),
          ),
        )
        .limit(1);
      expect(row?.lastReadMessageId?.toString()).toBe(messageId);
      expect(row?.mentionCount).toBe(0);
    } finally {
      await listening.close();
    }
  });

  it('only to whoever reads: the others in the channel learn nothing', async () => {
    const sent = await byAna('POST', `/api/v1/channels/${channel}/messages`, { content: 'otro' });
    const messageId = String(sent.body?.['id']);
    const luisHears = await listen(luis.id);
    const anaHears = await listen(ana.id);
    try {
      expect(
        (await byAna('PUT', `/api/v1/channels/${channel}/read-state`, { messageId })).status,
      ).toBe(204);
      await until(() => (anaHears.acks().length > 0 ? true : null));
      await wait(200);
      expect(luisHears.acks()).toEqual([]);
    } finally {
      await Promise.all([luisHears.close(), anaHears.close()]);
    }
  });

  it('a channel you cannot see publishes nothing', async () => {
    const sent = await byAna('POST', `/api/v1/channels/${channel}/messages`, { content: 'más' });
    const messageId = String(sent.body?.['id']);
    const listening = await listen(luis.id);
    try {
      // Luis is not in the server.
      const attempt = await byLuis('PUT', `/api/v1/channels/${channel}/read-state`, { messageId });
      expect(attempt.status).toBe(404);
      await wait(200);
      expect(listening.acks()).toEqual([]);
    } finally {
      await listening.close();
    }
  });

  it('what you write is left read in the database without marking it (in the background, no event)', async () => {
    // Luis joins and leaves something unread for Ana; then Ana writes without opening the channel.
    const { code } = (await byAna('POST', `/api/v1/channels/${channel}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBeLessThan(300);
    await byLuis('POST', `/api/v1/channels/${channel}/messages`, { content: `<@${ana.id}> oye` });
    // The mention is counted in the background: make sure it is counted before Ana writes.
    await until(async () => ((await rowOf(ana.id, channel))?.mentionCount === 1 ? true : null));
    const listening = await listen(ana.id);
    try {
      const sent = await byAna('POST', `/api/v1/channels/${channel}/messages`, {
        content: 'lo mío',
      });
      const messageId = String(sent.body?.['id']);
      const row = await until(async () => {
        const read = await rowOf(ana.id, channel);
        return read?.lastReadMessageId === messageId ? read : null;
      });
      expect(row.mentionCount).toBe(0);
      // No ack: your sessions already treat it as read with their MESSAGE_CREATE.
      await wait(200);
      expect(listening.acks()).toEqual([]);
    } finally {
      await listening.close();
      await byLuis('DELETE', `/api/v1/guilds/${guild}/members/@me`);
    }
  });

  it('several at once: one statement and a single MESSAGE_ACK_BULK, without what you cannot see', async () => {
    const other = await byAna('POST', `/api/v1/guilds/${guild}/channels`, {
      name: 'otro',
      type: 'text',
    });
    expect(other.status).toBeLessThan(300);
    const otherId = String(other.body?.['id']);
    // A channel in a server of Luis's, where Ana is not.
    const foreign = (await byLuis('POST', '/api/v1/guilds', { name: 'Ajeno' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    const foreignId = foreign.channels.find((c) => c.type === 'text')?.id ?? '';

    const inForeign = String(
      (await byLuis('POST', `/api/v1/channels/${foreignId}/messages`, { content: 'x' })).body?.[
        'id'
      ],
    );
    const written = await byAna('POST', `/api/v1/channels/${otherId}/messages`, { content: 'y' });
    const inOther = String(written.body?.['id']);
    const lastInGeneral = String(
      (await byAna('POST', `/api/v1/channels/${channel}/messages`, { content: 'z' })).body?.['id'],
    );

    const anaListening = await listen(ana.id);
    const luisListening = await listen(luis.id);
    try {
      const marked = await byAna('PUT', '/api/v1/users/@me/read-states', {
        readStates: [
          { channelId: channel, messageId: lastInGeneral },
          { channelId: otherId, messageId: inOther },
          { channelId: foreignId, messageId: inForeign },
        ],
      });
      expect(marked.status).toBe(204);
      const [event] = await until(() =>
        anaListening.bulk().length > 0 ? anaListening.bulk() : null,
      );
      expect(event?.data).toEqual({
        readStates: [
          { channelId: channel, messageId: lastInGeneral },
          { channelId: otherId, messageId: inOther },
        ],
      });
      expect(anaListening.bulk()).toHaveLength(1);
      expect(anaListening.acks()).toEqual([]);
      expect((await rowOf(ana.id, otherId))?.lastReadMessageId).toBe(inOther);
      expect((await rowOf(ana.id, channel))?.lastReadMessageId).toBe(lastInGeneral);
      // Luis's stuff is not touched, and nothing reaches Luis.
      expect(await rowOf(ana.id, foreignId)).toBeNull();
      await wait(200);
      expect(luisListening.bulk()).toEqual([]);

      // It only moves forward: an older one doesn't take back what was read.
      expect(
        (
          await byAna('PUT', '/api/v1/users/@me/read-states', {
            readStates: [{ channelId: otherId, messageId: '1' }],
          })
        ).status,
      ).toBe(204);
      expect((await rowOf(ana.id, otherId))?.lastReadMessageId).toBe(inOther);
    } finally {
      await Promise.all([anaListening.close(), luisListening.close()]);
      await byLuis('DELETE', `/api/v1/guilds/${foreign.id}`);
    }
  });

  it('several at once: validates the shape (not empty, no duplicates, no more than 100)', async () => {
    const route = '/api/v1/users/@me/read-states';
    expect((await byAna('PUT', route, { readStates: [] })).status).toBe(400);
    expect(
      (
        await byAna('PUT', route, {
          readStates: [
            { channelId: channel, messageId: '1' },
            { channelId: channel, messageId: '2' },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await byAna('PUT', route, {
          readStates: Array.from({ length: 101 }, (_, i) => ({
            channelId: String(1000 + i),
            messageId: '1',
          })),
        })
      ).status,
    ).toBe(400);
  });
});

/** Someone's read-state row in a channel, or null if they don't have one. */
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
        lastReadMessageId: row.lastReadMessageId?.toString() ?? null,
        mentionCount: row.mentionCount,
      }
    : null;
}
