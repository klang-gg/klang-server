import { and, eq, schema } from '@klang/db';
import { ErrorCode, type AdminUserDetail, type PublicUser } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';

/**
 * Leaving a group, who keeps it, and closing a DM (docs/02, closing a DM and group owner;
 * docs/03, closing a DM), against the real API (the one in the `.env`). What gets told
 * through the gateway is checked by listening on Valkey, on each person's channels and the
 * guild's, in the order it goes out.
 *
 * Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

interface Event {
  readonly channel: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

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
  const username = `c${suffix}`;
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

async function request(
  user: User,
  method: string,
  path: string,
  body?: unknown,
  origin = WEB,
): Promise<ApiResponse> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...origin, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // The limits of docs/01 are not what is being tested here.
    if (response.status === 429 && attempt < 15) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
    };
  }
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await request(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  const accepted = await request(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, {
    type: 'friend',
  });
  expect(accepted.status).toBeLessThan(300);
}

const openDm = (from: User, to: User) =>
  request(from, 'POST', '/api/v1/users/@me/channels', { recipientIds: [to.id] });

const write = (from: User, channelId: string, content: string) =>
  request(from, 'POST', `/api/v1/channels/${channelId}/messages`, { content, nonce: content });

/** When this person closed the conversation, taken from the database. */
async function closedAt(guildId: string, userId: string): Promise<Date | null | undefined> {
  const [row] = await db
    .select({ closedAt: schema.guildMembers.closedAt })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row?.closedAt;
}

async function ownerOf(guildId: string): Promise<string | null> {
  const [row] = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, BigInt(guildId)))
    .limit(1);
  return row?.ownerId?.toString() ?? null;
}

/** What gets published on Valkey, in order: that's how we check what goes out before what. */
class Listener {
  readonly events: Event[] = [];
  private readonly valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

  constructor() {
    this.valkey.on('message', (channel: string, message: string) => {
      const { event, data } = JSON.parse(message) as Omit<Event, 'channel'>;
      this.events.push({ channel, event, data });
    });
  }

  async listen(...channels: string[]): Promise<void> {
    await this.valkey.subscribe(...channels);
  }

  clear(): void {
    this.events.length = 0;
  }

  async waitFor(match: (event: Event) => boolean, description: string): Promise<Event> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const found = this.events.find(match);
      if (found) return found;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`${description} did not go out: ${JSON.stringify(this.events)}`);
  }

  close(): void {
    this.valkey.disconnect();
  }
}

describe('leaving a group', () => {
  let ana: User;
  let luis: User;
  let marta: User;
  const listener = new Listener();

  beforeAll(async () => {
    [ana, luis, marta] = await Promise.all([
      createUser('Ana'),
      createUser('Luis'),
      createUser('Marta'),
    ]);
    await becomeFriends(ana, luis);
    await becomeFriends(ana, marta);
    await listener.listen(`user:${ana.id}`, `user:${luis.id}`, `user:${marta.id}`);
  }, 60_000);

  afterAll(() => {
    listener.close();
  });

  async function createGroup(): Promise<{ guildId: string; channelId: string }> {
    const group = await request(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, marta.id],
      name: 'Los del jueves',
    });
    expect(group.status).toBe(200);
    return {
      guildId: group.body?.['guildId'] as string,
      channelId: group.body?.['channelId'] as string,
    };
  }

  it('whoever leaves gets their CHANNEL_DELETE (without `closed`) and the rest, the list without them', async () => {
    const { guildId, channelId } = await createGroup();
    listener.clear();

    const leave = await request(
      luis,
      'DELETE',
      `/api/v1/channels/${channelId}/recipients/${luis.id}`,
    );
    expect(leave.status).toBe(204);

    const removal = await listener.waitFor(
      (e) => e.channel === `user:${luis.id}` && e.event === 'CHANNEL_DELETE',
      'Luis’s CHANNEL_DELETE',
    );
    expect(removal.data).toEqual({ guildId, channelId });

    const change = await listener.waitFor(
      (e) => e.channel === `user:${ana.id}` && e.event === 'CHANNEL_UPDATE',
      'Ana’s CHANNEL_UPDATE',
    );
    const recipients = change.data['recipients'] as PublicUser[];
    expect(recipients.map((r) => r.id)).toEqual([marta.id]);

    // He's not inside anymore: he neither reads nor writes.
    expect((await request(luis, 'GET', `/api/v1/channels/${channelId}/messages`)).status).toBe(404);
    // Again, nothing to remove: 404.
    const again = await request(
      luis,
      'DELETE',
      `/api/v1/channels/${channelId}/recipients/${luis.id}`,
    );
    expect(again.status).toBe(404);
  });

  it('kicking someone else is only for the owner', async () => {
    const { channelId } = await createGroup();
    const kick = await request(
      luis,
      'DELETE',
      `/api/v1/channels/${channelId}/recipients/${marta.id}`,
    );
    expect(kick.status).toBe(403);
    expect(kick.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
  });

  it('if the owner leaves, it goes to whoever has been in longest, and it’s told with the CHANNEL_UPDATE', async () => {
    const { guildId, channelId } = await createGroup();
    // Luis and Marta joined at the same time (when it was created): on a tie, the lowest id.
    // So that it doesn't depend on that, Marta becomes the one who's been in longer.
    await db
      .update(schema.guildMembers)
      .set({ joinedAt: new Date(Date.now() - 60_000) })
      .where(
        and(
          eq(schema.guildMembers.guildId, BigInt(guildId)),
          eq(schema.guildMembers.userId, BigInt(marta.id)),
        ),
      );
    listener.clear();

    expect(
      (await request(ana, 'DELETE', `/api/v1/channels/${channelId}/recipients/${ana.id}`)).status,
    ).toBe(204);
    expect(await ownerOf(guildId)).toBe(marta.id);

    const toLuis = await listener.waitFor(
      (e) => e.channel === `user:${luis.id}` && e.event === 'CHANNEL_UPDATE',
      'Luis’s CHANNEL_UPDATE',
    );
    expect(toLuis.data['ownerId']).toBe(marta.id);
    // By join order: Marta (who's been in longer) before anyone.
    expect((toLuis.data['recipients'] as PublicUser[]).map((r) => r.id)).toEqual([marta.id]);

    // The new owner can kick Luis; she's left alone, and the group is still hers.
    expect(
      (await request(marta, 'DELETE', `/api/v1/channels/${channelId}/recipients/${luis.id}`))
        .status,
    ).toBe(204);
    expect(await ownerOf(guildId)).toBe(marta.id);
    expect((await write(marta, channelId, 'sigo aquí')).status).toBe(201);

    // And if the last one leaves, it's left with nobody and no owner, but it isn't deleted.
    expect((await request(marta, 'DELETE', `/api/v1/channels/${channelId}`)).status).toBe(204);
    expect(await ownerOf(guildId)).toBeNull();
    const [guild] = await db
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(guildId)))
      .limit(1);
    expect(guild?.id.toString()).toBe(guildId);
  });

  it('on equal join time, the lowest id inherits', async () => {
    const { guildId, channelId } = await createGroup();
    expect((await request(ana, 'DELETE', `/api/v1/channels/${channelId}`)).status).toBe(204);
    const lowest = BigInt(luis.id) < BigInt(marta.id) ? luis.id : marta.id;
    expect(await ownerOf(guildId)).toBe(lowest);
  });

  it('DELETE /channels/:id in a group is leaving, like in Discord', async () => {
    const { guildId, channelId } = await createGroup();
    listener.clear();
    expect((await request(marta, 'DELETE', `/api/v1/channels/${channelId}`)).status).toBe(204);
    const removal = await listener.waitFor(
      (e) => e.channel === `user:${marta.id}` && e.event === 'CHANNEL_DELETE',
      'Marta’s CHANNEL_DELETE',
    );
    expect(removal.data).toEqual({ guildId, channelId });
    expect((await request(marta, 'GET', `/api/v1/channels/${channelId}/messages`)).status).toBe(
      404,
    );
  });
});

describe('closing a DM', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let dm: { guildId: string; channelId: string };
  const listener = new Listener();

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([
      createUser('Ana'),
      createUser('Luis'),
      createUser('Carla'),
    ]);
    const opened = await openDm(ana, luis);
    dm = {
      guildId: opened.body?.['guildId'] as string,
      channelId: opened.body?.['channelId'] as string,
    };
    expect((await write(luis, dm.channelId, 'hola, Ana')).status).toBe(201);
    await listener.listen(`user:${ana.id}`, `user:${luis.id}`, `guild:${dm.guildId}`);
  }, 60_000);

  afterAll(() => {
    listener.close();
  });

  it('closing is 204, only for whoever asks, and is told only to their sessions', async () => {
    listener.clear();
    expect((await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`)).status).toBe(204);

    const closed = await closedAt(dm.guildId, ana.id);
    expect(closed).toBeInstanceOf(Date);
    expect(await closedAt(dm.guildId, luis.id)).toBeNull();

    const removal = await listener.waitFor(
      (e) => e.channel === `user:${ana.id}` && e.event === 'CHANNEL_DELETE',
      'Ana’s CHANNEL_DELETE',
    );
    expect(removal.data).toEqual({ ...dm, closed: true });
    // Luis isn't told anything.
    await new Promise((done) => setTimeout(done, 200));
    expect(listener.events.some((e) => e.channel === `user:${luis.id}`)).toBe(false);

    // She's still inside: she can read, and Luis still sees it the same.
    expect((await request(ana, 'GET', `/api/v1/channels/${dm.channelId}/messages`)).status).toBe(
      200,
    );
    expect((await request(luis, 'GET', `/api/v1/channels/${dm.channelId}/messages`)).status).toBe(
      200,
    );

    // Idempotent: again it's 204 and the date is the first one's.
    expect((await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`)).status).toBe(204);
    expect((await closedAt(dm.guildId, ana.id))?.getTime()).toBe(closed?.getTime());
  });

  it('it comes back when the other one writes: their CHANNEL_CREATE goes out before the MESSAGE_CREATE', async () => {
    await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`);
    listener.clear();

    const message = await write(luis, dm.channelId, '¿sigues ahí?');
    expect(message.status).toBe(201);
    expect(await closedAt(dm.guildId, ana.id)).toBeNull();

    const created = await listener.waitFor(
      (e) => e.channel === `guild:${dm.guildId}` && e.event === 'MESSAGE_CREATE',
      'the message',
    );
    const reopen = listener.events.findIndex(
      (e) => e.channel === `user:${ana.id}` && e.event === 'CHANNEL_CREATE',
    );
    expect(reopen).toBeGreaterThanOrEqual(0);
    expect(reopen).toBeLessThan(listener.events.indexOf(created));
    const conversation = listener.events[reopen]?.data;
    expect(conversation?.['channelId']).toBe(dm.channelId);
    expect(conversation?.['lastMessageId']).toBe(message.body?.['id']);
    expect((conversation?.['recipients'] as PublicUser[]).map((r) => r.id)).toEqual([luis.id]);
    // Luis, who didn't have it closed, gets no reopening.
    expect(
      listener.events.some((e) => e.channel === `user:${luis.id}` && e.event === 'CHANNEL_CREATE'),
    ).toBe(false);
  });

  it('it also comes back when whoever closed it writes', async () => {
    await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`);
    expect((await write(ana, dm.channelId, 'vuelvo yo')).status).toBe(201);
    expect(await closedAt(dm.guildId, ana.id)).toBeNull();
  });

  it('with "Send message" it comes back only for whoever asks', async () => {
    await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`);
    await request(luis, 'DELETE', `/api/v1/channels/${dm.channelId}`);
    listener.clear();

    const again = await openDm(ana, luis);
    expect(again.status).toBe(200);
    expect(again.body?.['channelId']).toBe(dm.channelId);
    // With its last message: that's what places it in the list.
    expect(typeof again.body?.['lastMessageId']).toBe('string');
    expect(await closedAt(dm.guildId, ana.id)).toBeNull();
    expect(await closedAt(dm.guildId, luis.id)).toBeInstanceOf(Date);

    await listener.waitFor(
      (e) => e.channel === `user:${ana.id}` && e.event === 'CHANNEL_CREATE',
      'Ana’s CHANNEL_CREATE',
    );
    expect(listener.events.some((e) => e.channel === `user:${luis.id}`)).toBe(false);

    // Luis gets it back as soon as Ana writes.
    expect((await write(ana, dm.channelId, 'te escribo')).status).toBe(201);
    expect(await closedAt(dm.guildId, luis.id)).toBeNull();
  });

  it('sending in an open DM costs no extra query', async () => {
    // With the access cache warm (the previous message), sending in an open DM takes the
    // same queries as before it could be closed (message-path.test.ts).
    await write(luis, dm.channelId, 'calentando');
    const open = await fetch(`${API}/api/v1/channels/${dm.channelId}/messages`, {
      method: 'POST',
      headers: { ...WEB, 'content-type': 'application/json', cookie: luis.cookie },
      body: JSON.stringify({ content: 'abierto', nonce: 'abierto' }),
    });
    const queries = (timing: string | null) =>
      Number(/db;desc="(\d+) queries"/.exec(timing ?? '')?.[1] ?? Number.NaN);
    expect(open.status).toBe(201);
    expect(queries(open.headers.get('server-timing'))).toBeLessThanOrEqual(4);
  });

  it('you can’t close someone else’s conversation', async () => {
    expect((await request(carla, 'DELETE', `/api/v1/channels/${dm.channelId}`)).status).toBe(404);
    expect(await closedAt(dm.guildId, ana.id)).toBeNull();
  });

  it('the staff see on the user detail whether she has it closed (`cerradaEn`)', async () => {
    await request(ana, 'DELETE', `/api/v1/channels/${dm.channelId}`);
    const admin = await createUser('Equipo');
    await db.insert(schema.staffMembers).values({ userId: BigInt(admin.id), role: 'admin' });
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, BigInt(admin.id)));
    // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
    await db
      .update(schema.sessions)
      .set({ twoFactorVerifiedAt: new Date() })
      .where(eq(schema.sessions.userId, BigInt(admin.id)));

    const detail = await request(admin, 'GET', `/api/admin/v1/users/${ana.id}`, undefined, ADMIN);
    expect(detail.status).toBe(200);
    const conversations = (detail.body as unknown as AdminUserDetail).conversations;
    const hers = conversations.find((c) => c.channelId === dm.channelId);
    expect(hers?.closedAt).toBe((await closedAt(dm.guildId, ana.id))?.toISOString());

    const luisDetail = await request(
      admin,
      'GET',
      `/api/admin/v1/users/${luis.id}`,
      undefined,
      ADMIN,
    );
    const luisConversation = (luisDetail.body as unknown as AdminUserDetail).conversations.find(
      (c) => c.channelId === dm.channelId,
    );
    expect(luisConversation?.closedAt).toBeNull();
  });
});
