import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * The notification level of each person in each server (docs/02 and docs/03, notification
 * level; Klang 0.0.24) against the real API (the one in the `.env`): the route stores it in your
 * member row (`mentions` as NULL), answers as it ends up and reaches your sessions; only in a
 * server you're a member of; only the three levels; it goes in the data export with the
 * membership, and leaving the server takes it with the row.
 *
 * It only touches what these tests create: their people and their server.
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
      username: `nl${suffix}`,
      displayName: 'Avisos',
      email: `nl${suffix}@ejemplo.com`,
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
    levels: () => received.filter((r) => r.event === GatewayEvent.USER_NOTIFICATION_LEVEL_UPDATE),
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

/** The stored level, or `undefined` if there's no member row. */
async function storedLevel(guildId: string, userId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ level: schema.guildMembers.notificationLevel })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row === undefined ? undefined : row.level;
}

/** The limit on muting, which this route shares. */
async function clearLimits(): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', 'rl:mute*', 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await valkey.del(...keys);
  } while (cursor !== '0');
}

describe('notification level', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asEva: ReturnType<typeof actingAs>;
  let server: string;
  let dmGuild: string;
  const route = (guildId: string) => `/api/v1/users/@me/guilds/${guildId}/notification-level`;

  beforeAll(async () => {
    [ana, luis, eva] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asEva = actingAs(eva);
    const created = (await asAna('POST', '/api/v1/guilds', { name: 'Avisos' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    server = created.id;
    const general = created.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {}))
      .body as unknown as { code: string };
    expect((await asLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    const opened = (await asLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [eva.id] }))
      .body as { guildId: string };
    dmGuild = opened.guildId;
  }, 30_000);

  beforeEach(async () => {
    await clearLimits();
  });

  afterAll(async () => {
    await clearLimits();
    await asAna('DELETE', `/api/v1/guilds/${server}`);
  });

  it('by default it is NULL ("only mentions"): nobody changes on deploying', async () => {
    expect(await storedLevel(server, luis.id)).toBeNull();
    expect(await storedLevel(server, ana.id)).toBeNull();
  });

  it('is stored for you, answers as it ends up and reaches your sessions', async () => {
    const listening = await listen(luis.id);
    const all = await asLuis('PUT', route(server), { level: 'all' });
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ guildId: server, level: 'all' });
    expect(await storedLevel(server, luis.id)).toBe('all');
    // Ana's stays as it was: the level is Luis's.
    expect(await storedLevel(server, ana.id)).toBeNull();

    expect((await asLuis('PUT', route(server), { level: 'nothing' })).status).toBe(200);
    expect(await storedLevel(server, luis.id)).toBe('nothing');

    // "Only mentions" goes back to NULL, and says so.
    const back = await asLuis('PUT', route(server), { level: 'mentions' });
    expect(back.body).toEqual({ guildId: server, level: 'mentions' });
    expect(await storedLevel(server, luis.id)).toBeNull();

    await waitFor(() => (listening.levels().length >= 3 ? true : null));
    expect(listening.levels().map((r) => r.data)).toEqual([
      { guildId: server, level: 'all' },
      { guildId: server, level: 'nothing' },
      { guildId: server, level: 'mentions' },
    ]);
    await listening.close();
  });

  it('only a server you are a member of: not someone else’s, nor a DM', async () => {
    const foreign = await asEva('PUT', route(server), { level: 'all' });
    expect(foreign.status).toBe(404);
    expect(foreign.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    expect(await storedLevel(server, eva.id)).toBeUndefined();

    // A DM has no level: it's muted whole.
    const dm = await asLuis('PUT', route(dmGuild), { level: 'all' });
    expect(dm.status).toBe(404);
    expect(dm.body?.['code']).toBe(ErrorCode.UNKNOWN_GUILD);
    expect(await storedLevel(dmGuild, luis.id)).toBeNull();

    expect((await asLuis('PUT', route('1234567890'), { level: 'all' })).status).toBe(404);
  });

  it('only the three levels, and with a session', async () => {
    for (const body of [{ level: 'everything' }, { level: null }, {}, { level: 'all', x: 1 }]) {
      const bad = await asLuis('PUT', route(server), body);
      expect(bad.status).toBe(400);
    }
    expect((await asLuis('PUT', route('not-an-id'), { level: 'all' })).status).toBe(400);
    expect(await storedLevel(server, luis.id)).toBeNull();
    const noSession = await fetch(`${API}${route(server)}`, {
      method: 'PUT',
      headers: { ...WEB, 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'all' }),
    });
    expect(noSession.status).toBe(401);
  });

  it('goes in the data export with the membership; leaving takes it with the row', async () => {
    expect((await asLuis('PUT', route(server), { level: 'nothing' })).status).toBe(200);
    const exported = await fetch(`${API}/api/v1/users/@me/export`, {
      headers: { ...WEB, cookie: luis.cookie },
    });
    expect(exported.status).toBe(200);
    const data = (await exported.json()) as {
      memberships: { id: string; type: string; notificationLevel: string | null }[];
    };
    expect(data.memberships).toContainEqual(
      expect.objectContaining({ id: server, type: 'server', notificationLevel: 'nothing' }),
    );
    expect(data.memberships).toContainEqual(
      expect.objectContaining({ id: dmGuild, type: 'dm', notificationLevel: null }),
    );

    expect((await asLuis('DELETE', `/api/v1/guilds/${server}/members/@me`)).status).toBe(204);
    expect(await storedLevel(server, luis.id)).toBeUndefined();
  });
});
