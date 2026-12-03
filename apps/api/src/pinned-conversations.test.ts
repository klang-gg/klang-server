import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, PINNED_CONVERSATIONS_LIMIT } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Pinning conversations (docs/02 and docs/03, pinned conversations) against the real
 * API (the one in `.env`): pinning and unpinning a DM and a group, the cap of ten (also
 * with two at once), that you only pin what's yours and in your list (not someone else's,
 * not a server, not a closed DM), that closing a DM or leaving a group unpins it and it
 * comes back unpinned, the event to your sessions and the export.
 *
 * It only touches what these tests create: their people, their server, their DMs and
 * their group.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface ApiResult {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}
interface Conversation {
  readonly guildId: string;
  readonly channelId: string;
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
  const username = `fi${suffix}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: 'Fijar',
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as { id: string };
  return { cookie, id: me.id, username };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResult> => {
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
      body: (text === '' ? null : JSON.parse(text)) as ApiResult['body'],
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
    pins: () => received.filter((r) => r.event === GatewayEvent.USER_CONVERSATION_PIN_UPDATE),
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

/** This person's row in the guild, or null if they have none. */
async function rowOf(guildId: string, userId: string) {
  const [row] = await db
    .select({
      pinnedAt: schema.guildMembers.pinnedAt,
      closedAt: schema.guildMembers.closedAt,
    })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The limits of what the test does many times: pinning, opening DMs and writing. */
async function clearLimits(): Promise<void> {
  for (const pattern of ['rl:pin-conversation*', 'rl:dm-create*', 'rl:message:*']) {
    let cursor = '0';
    do {
      const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await valkey.del(...keys);
    } while (cursor !== '0');
  }
}

const pinRoute = (guildId: string) => `/api/v1/users/@me/guilds/${guildId}/pin`;

describe('pinning conversations', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asEva: ReturnType<typeof actingAs>;
  let server: string;
  let withLuis: Conversation;
  let group: Conversation;

  async function openDm(from: ReturnType<typeof actingAs>, recipient: User): Promise<Conversation> {
    const opened = await from('POST', '/api/v1/users/@me/channels', {
      recipientIds: [recipient.id],
    });
    expect(opened.status).toBe(200);
    const body = opened.body as unknown as Conversation;
    return { guildId: body.guildId, channelId: body.channelId };
  }

  async function becomeFriends(a: User, b: User): Promise<void> {
    await actingAs(a)('POST', '/api/v1/users/@me/relationships', { username: b.username });
    const accepted = await actingAs(b)('PUT', `/api/v1/users/@me/relationships/${a.id}`, {
      type: 'friend',
    });
    expect(accepted.status).toBeLessThan(300);
  }

  beforeAll(async () => {
    [ana, luis, eva] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asEva = actingAs(eva);
    await clearLimits();
    server = ((await asAna('POST', '/api/v1/guilds', { name: 'Fijadas' })).body as { id: string })
      .id;
    withLuis = await openDm(asAna, luis);
    await becomeFriends(ana, luis);
    await becomeFriends(ana, eva);
    const created = await asAna('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, eva.id],
    });
    expect(created.status).toBe(200);
    group = created.body as unknown as Conversation;
  }, 30_000);

  beforeEach(async () => {
    await clearLimits();
  });

  afterAll(async () => {
    await clearLimits();
    await asAna('DELETE', `/api/v1/guilds/${server}`);
  });

  it('pinning and unpinning a DM: it is saved, comes back as it ends up and reaches your sessions', async () => {
    const listening = await listen(ana.id);
    try {
      const before = Date.now();
      const pinned = await asAna('PUT', pinRoute(withLuis.guildId));
      expect(pinned.status).toBe(200);
      expect(pinned.body?.['guildId']).toBe(withLuis.guildId);
      const since = Date.parse(String(pinned.body?.['pinnedAt']));
      expect(since).toBeGreaterThanOrEqual(before - 1000);
      expect((await rowOf(withLuis.guildId, ana.id))?.pinnedAt?.getTime()).toBe(since);
      // Nothing changes for Luis: the pin is Ana's.
      expect((await rowOf(withLuis.guildId, luis.id))?.pinnedAt).toBeNull();

      const [event] = await until(() => (listening.pins().length > 0 ? listening.pins() : null));
      expect(event?.data).toEqual({
        guildId: withLuis.guildId,
        pinnedAt: new Date(since).toISOString(),
      });

      // Pinning it again doesn't move it: same date, and nothing to report.
      const again = await asAna('PUT', pinRoute(withLuis.guildId));
      expect(again.status).toBe(200);
      expect(again.body?.['pinnedAt']).toBe(new Date(since).toISOString());

      // Unpinning, also twice in a row.
      expect((await asAna('DELETE', pinRoute(withLuis.guildId))).status).toBe(204);
      expect((await rowOf(withLuis.guildId, ana.id))?.pinnedAt).toBeNull();
      expect((await asAna('DELETE', pinRoute(withLuis.guildId))).status).toBe(204);

      await until(() => (listening.pins().length >= 2 ? true : null));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(listening.pins().map((r) => r.data)).toEqual([
        { guildId: withLuis.guildId, pinnedAt: new Date(since).toISOString() },
        { guildId: withLuis.guildId, pinnedAt: null },
      ]);
    } finally {
      await listening.close();
    }
  });

  it("only what's yours and in your list: not someone else's, not a server", async () => {
    // Eva isn't in Ana and Luis's DM.
    const notHers = await asEva('PUT', pinRoute(withLuis.guildId));
    expect(notHers.status).toBe(404);
    expect(notHers.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    expect((await asEva('DELETE', pinRoute(withLuis.guildId))).status).toBe(404);

    // A server isn't pinned: it has its place in the rail.
    const ofServer = await asAna('PUT', pinRoute(server));
    expect(ofServer.status).toBe(404);
    expect(ofServer.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    expect((await rowOf(server, ana.id))?.pinnedAt).toBeNull();

    // A malformed id doesn't get to look at anything.
    expect((await asAna('PUT', pinRoute('no-es-un-id'))).status).toBe(400);
  });

  it("closing a pinned DM unpins it, closed it can't be pinned, and it comes back unpinned", async () => {
    const dm = await openDm(asEva, ana);
    expect((await asAna('PUT', pinRoute(dm.guildId))).status).toBe(200);

    expect((await asAna('DELETE', `/api/v1/channels/${dm.channelId}`)).status).toBe(204);
    const closed = await rowOf(dm.guildId, ana.id);
    expect(closed?.closedAt).not.toBeNull();
    expect(closed?.pinnedAt).toBeNull();

    // Closed, it isn't in her list: it can't be pinned.
    const pinClosed = await asAna('PUT', pinRoute(dm.guildId));
    expect(pinClosed.status).toBe(404);
    expect(pinClosed.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    // Unpinning it has nothing to do, and doesn't fail.
    expect((await asAna('DELETE', pinRoute(dm.guildId))).status).toBe(204);

    // Eva writes and the DM comes back to Ana's list, unpinned.
    const written = await asEva('POST', `/api/v1/channels/${dm.channelId}/messages`, {
      content: 'hola',
      nonce: 'fijar-vuelve',
    });
    expect(written.status).toBe(201);
    const back = await rowOf(dm.guildId, ana.id);
    expect(back?.closedAt).toBeNull();
    expect(back?.pinnedAt).toBeNull();
  });

  it('leaving a pinned group takes the pin with it, and if you are added back it comes in unpinned', async () => {
    expect((await asLuis('PUT', pinRoute(group.guildId))).status).toBe(200);
    expect((await rowOf(group.guildId, luis.id))?.pinnedAt).not.toBeNull();

    expect(
      (await asLuis('DELETE', `/api/v1/channels/${group.channelId}/recipients/${luis.id}`)).status,
    ).toBe(204);
    expect(await rowOf(group.guildId, luis.id)).toBeNull();
    expect((await asLuis('PUT', pinRoute(group.guildId))).status).toBe(404);

    expect(
      (await asAna('PUT', `/api/v1/channels/${group.channelId}/recipients/${luis.id}`)).status,
    ).toBeLessThan(300);
    expect((await rowOf(group.guildId, luis.id))?.pinnedAt).toBeNull();
  });

  it(`the cap: ${String(PINNED_CONVERSATIONS_LIMIT)} per person, also with two at once`, async () => {
    const me = await createUser();
    const asMe = actingAs(me);
    const others = await Promise.all(
      Array.from({ length: PINNED_CONVERSATIONS_LIMIT + 1 }, () => createUser()),
    );
    const dms: Conversation[] = [];
    for (const other of others) {
      // Opening new DMs has its limit (ten every ten minutes), and eleven are opened here.
      if (dms.length === 5) await clearLimits();
      dms.push(await openDm(asMe, other));
    }

    // Nine, one at a time.
    for (const dm of dms.slice(0, PINNED_CONVERSATIONS_LIMIT - 1)) {
      expect((await asMe('PUT', pinRoute(dm.guildId))).status).toBe(200);
    }

    // The tenth and the eleventh at once: one gets in and the other is left out.
    const tenth = dms[PINNED_CONVERSATIONS_LIMIT - 1];
    const eleventh = dms[PINNED_CONVERSATIONS_LIMIT];
    if (!tenth || !eleventh) throw new Error('Conversations are missing.');
    const atOnce = await Promise.all([
      asMe('PUT', pinRoute(tenth.guildId)),
      asMe('PUT', pinRoute(eleventh.guildId)),
    ]);
    expect(atOnce.map((r) => r.status).sort()).toEqual([200, 400]);
    const leftOut = atOnce.find((r) => r.status === 400);
    expect(leftOut?.body?.['code']).toBe(ErrorCode.CONVERSATION_PINS_LIMIT_REACHED);
    expect(leftOut?.body?.['details']).toMatchObject({ max: PINNED_CONVERSATIONS_LIMIT });

    const memberships = await db
      .select({ guildId: schema.guildMembers.guildId })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, BigInt(me.id)))
      .limit(50)
      .then((rows) => rows.length);
    expect(memberships).toBe(PINNED_CONVERSATIONS_LIMIT + 1);
    const withDate = (await Promise.all(dms.map((dm) => rowOf(dm.guildId, me.id)))).filter(
      (row) => row?.pinnedAt,
    );
    expect(withDate).toHaveLength(PINNED_CONVERSATIONS_LIMIT);

    // Pinning one that already is doesn't count as another: it still works with the cap full.
    const first = dms[0];
    if (!first) throw new Error('The first one is missing.');
    expect((await asMe('PUT', pinRoute(first.guildId))).status).toBe(200);

    // Unpinning one makes room.
    expect((await asMe('DELETE', pinRoute(first.guildId))).status).toBe(204);
    const wasLeftOut = atOnce[0].status === 400 ? tenth : eleventh;
    expect((await asMe('PUT', pinRoute(wasLeftOut.guildId))).status).toBe(200);
  }, 60_000);

  it('shows up in the export', async () => {
    expect((await asAna('PUT', pinRoute(withLuis.guildId))).status).toBe(200);
    const response = await fetch(`${API}/api/v1/users/@me/export`, {
      headers: { ...WEB, cookie: ana.cookie },
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as {
      memberships: { id: string; pinnedAt: string | null }[];
    };
    const dm = data.memberships.find((m) => m.id === withLuis.guildId);
    expect(dm?.pinnedAt).toBe((await rowOf(withLuis.guildId, ana.id))?.pinnedAt?.toISOString());
    const ofServer = data.memberships.find((m) => m.id === server);
    expect(ofServer?.pinnedAt).toBeNull();
  });
});
