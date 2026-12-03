import {
  and,
  eq,
  followedThreadsOf,
  inArray,
  loadMemberRecords,
  loadServers,
  memberRecordKey,
  schema,
  serverFor,
  serverViewFor,
} from '@klang/db';
import {
  ErrorCode,
  MAX_ACTIVE_THREADS_PER_GUILD,
  MessageFlag,
  Permission,
  fromTimestamp,
  generate,
  type Message,
  type SearchResult,
  type Thread,
  type ThreadList,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Public threads against the real API (the one in the `.env`), docs/02, public threads: opening
 * them from a message and standalone, their permissions (the parent's, with its category, and
 * locked ones), the caps, following, the lists, deleting, `message_count`, the `READY`'s, the
 * search, and that a server's channel list never has a thread.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const DAY = 24 * 60 * 60 * 1000;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
  readonly details?: unknown;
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
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `t${suffix}`,
      displayName: 'Thread tester',
      email: `t${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in webhooks.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        cookie: user.cookie,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

interface Envelope {
  readonly event: string;
  readonly data: Record<string, unknown>;
  readonly visibleIn?: string;
}

describe('public threads', () => {
  let ana: User; // the owner
  let luis: User; // a member
  let carla: User; // a member who loses access to some channels
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asCarla: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  let everyoneRole: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; envelope: Envelope }[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, luis, carla].flatMap((u) => [
      `rl:global:${u.id}`,
      `rl:thread-create:${u.id}`,
      `rl:thread-manage:${u.id}`,
      `rl:thread-list:${u.id}`,
      `rl:message-edit:${u.id}`,
      `rl:search:${u.id}`,
    ]);
    await valkey.del(...keys);
    const messageKeys = await valkey.keys('rl:message:*');
    if (messageKeys.length > 0) await valkey.del(...messageKeys);
  }

  async function post(as: ReturnType<typeof actingAs>, channel: string, content: string) {
    return as<Message & WithError>('POST', `/api/v1/channels/${channel}/messages`, { content });
  }

  async function newChannel(name: string, parentId?: string): Promise<string> {
    const created = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
      type: 'text',
      name,
      ...(parentId === undefined ? {} : { parentId }),
    });
    expect(created.status).toBe(201);
    return created.body.id;
  }

  async function overwrite(channel: string, target: string, allow: bigint, deny: bigint) {
    const result = await asAna('PUT', `/api/v1/channels/${channel}/permissions/${target}`, {
      targetType: target === everyoneRole ? 'role' : 'member',
      allow: String(allow),
      deny: String(deny),
    });
    expect(result.status).toBe(204);
  }

  async function openFromMessage(as: ReturnType<typeof actingAs>, channel: string, name: string) {
    const starter = await post(as, channel, `starter of ${name}`);
    expect(starter.status).toBe(201);
    const thread = await as<Thread & WithError>(
      'POST',
      `/api/v1/channels/${channel}/messages/${starter.body.id}/threads`,
      { name },
    );
    return { starter: starter.body, thread };
  }

  async function threadRow(id: string) {
    const [row] = await db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, BigInt(id)))
      .limit(1);
    return row;
  }

  async function followers(id: string): Promise<string[]> {
    const rows = await db
      .select({ userId: schema.threadMembers.userId })
      .from(schema.threadMembers)
      .where(eq(schema.threadMembers.threadId, BigInt(id)))
      .limit(100);
    return rows.map((row) => row.userId.toString()).sort();
  }

  async function waitFor(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('It did not happen in time.');
  }

  async function read(channel: string, id: string): Promise<Message | undefined> {
    const page = await asAna<Message[]>(
      'GET',
      `/api/v1/channels/${channel}/messages?around=${id}&limit=3`,
    );
    return page.body.find((m) => m.id === id);
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asCarla = actingAs(carla);
    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles?: { id: string; isEveryone: boolean; permissions: string }[];
    }>('POST', '/api/v1/guilds', { name: 'Threads' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const everyone = guild.body.roles?.find((role) => role.isEveryone);
    everyoneRole = everyone?.id ?? '';
    expect(everyoneRole).not.toBe('');
    // A new server's @everyone opens threads and writes in them (docs/04).
    const permissions = BigInt(everyone?.permissions ?? '0');
    expect(permissions & Permission.CREATE_THREADS).toBe(Permission.CREATE_THREADS);
    expect(permissions & Permission.SEND_MESSAGES_IN_THREADS).toBe(
      Permission.SEND_MESSAGES_IN_THREADS,
    );
    expect(permissions & Permission.MANAGE_THREADS).toBe(0n);
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asCarla('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    listener.on('message', (channel: string, message: string) => {
      events.push({ channel, envelope: JSON.parse(message) as Envelope });
    });
    await listener.subscribe(
      `guild:${server}`,
      `user:${ana.id}`,
      `user:${luis.id}`,
      `user:${carla.id}`,
    );
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('opening one from a message', () => {
    it('has the message’s id, marks the message and its creator follows it', async () => {
      events.length = 0;
      const { starter, thread } = await openFromMessage(asLuis, general, 'Saturday tournament');
      expect(thread.status).toBe(201);
      expect(thread.body.id).toBe(starter.id);
      expect(thread.body).toMatchObject({
        parentId: general,
        guildId: server,
        name: 'Saturday tournament',
        ownerId: luis.id,
        locked: false,
        messageCount: 0,
        following: true,
      });
      // Active from its creation, even if the message were old: its last activity is now.
      expect(BigInt(thread.body.lastMessageId ?? '0')).toBeGreaterThan(BigInt(starter.id));
      expect(await followers(thread.body.id)).toEqual([luis.id]);

      const message = await read(general, starter.id);
      expect((message?.flags ?? 0) & MessageFlag.HAS_THREAD).toBe(MessageFlag.HAS_THREAD);
      expect(message?.thread).toMatchObject({
        id: starter.id,
        name: 'Saturday tournament',
        messageCount: 0,
      });

      await waitFor(() => events.some((e) => e.envelope.event === 'THREAD_CREATE'));
      const created = events.find((e) => e.envelope.event === 'THREAD_CREATE');
      expect(created?.channel).toBe(`guild:${server}`);
      expect(created?.envelope.visibleIn).toBe(general);
      await waitFor(() =>
        events.some(
          (e) => e.channel === `user:${luis.id}` && e.envelope.event === 'THREAD_MEMBER_UPDATE',
        ),
      );
      // No notice in the channel: the message itself shows it.
      const page = await asAna<Message[]>('GET', `/api/v1/channels/${general}/messages?limit=5`);
      expect(page.body.some((m) => m.type === 'thread_created')).toBe(false);
    });

    it('a message has one thread at most; a notice or a message in a thread has none', async () => {
      const { starter } = await openFromMessage(asLuis, general, 'Once');
      const again = await asAna(
        'POST',
        `/api/v1/channels/${general}/messages/${starter.id}/threads`,
        { name: 'Twice' },
      );
      expect(again.status).toBe(400);
      expect(again.body.code).toBe(ErrorCode.THREAD_ALREADY_EXISTS);

      // A message inside the thread can't open another thread.
      const inside = await post(asLuis, starter.id, 'inside');
      expect(inside.status).toBe(201);
      const nested = await asLuis(
        'POST',
        `/api/v1/channels/${starter.id}/messages/${inside.body.id}/threads`,
        { name: 'Nested' },
      );
      expect(nested.status).toBe(400);
      expect(nested.body.code).toBe(ErrorCode.THREAD_NOT_ALLOWED);

      // Nor a name of only spaces, nor from a message of another channel.
      const blank = await asLuis(
        'POST',
        `/api/v1/channels/${general}/messages/${generate().toString()}/threads`,
        { name: '   ' },
      );
      expect(blank.status).toBe(400);
      const unknown = await asLuis(
        'POST',
        `/api/v1/channels/${general}/messages/${generate().toString()}/threads`,
        { name: 'Ghost' },
      );
      expect(unknown.status).toBe(404);
    });
  });

  describe('writing in a thread', () => {
    it('goes through the message pipeline: counted, to whoever sees the channel, and followed', async () => {
      const { thread } = await openFromMessage(asAna, general, 'Pipeline');
      const id = thread.body.id;
      const parentBefore = (await threadRow(general))?.lastMessageId;
      events.length = 0;

      const sent = await post(asLuis, id, `hello <@${carla.id}>`);
      expect(sent.status).toBe(201);
      expect(sent.body.channelId).toBe(id);
      expect((await threadRow(id))?.messageCount).toBe(1);
      // The channel's own unreads don't move with its threads' messages.
      expect((await threadRow(general))?.lastMessageId).toBe(parentBefore);

      await waitFor(() => events.some((e) => e.envelope.event === 'MESSAGE_CREATE'));
      const created = events.find((e) => e.envelope.event === 'MESSAGE_CREATE');
      expect(created?.envelope.visibleIn).toBe(general);

      // Whoever writes and whoever is mentioned by name follow it, each told in their channel.
      await waitFor(async () => (await followers(id)).length === 3);
      expect(await followers(id)).toEqual([ana.id, luis.id, carla.id].sort());
      await waitFor(() =>
        events.some(
          (e) =>
            e.channel === `user:${carla.id}` &&
            e.envelope.event === 'THREAD_MEMBER_UPDATE' &&
            e.envelope.data['following'] === true,
        ),
      );

      // The “N replies” of the message it was born from.
      expect((await read(general, id))?.thread?.messageCount).toBe(1);

      // Deleting one takes it off the count, in the same transaction.
      const second = await post(asAna, id, 'second');
      expect((await threadRow(id))?.messageCount).toBe(2);
      expect(
        (await asAna('DELETE', `/api/v1/channels/${id}/messages/${second.body.id}`)).status,
      ).toBe(204);
      expect((await threadRow(id))?.messageCount).toBe(1);
      // A reaction in a thread reaches the channel's viewers too.
      events.length = 0;
      expect(
        (
          await asCarla(
            'PUT',
            `/api/v1/channels/${id}/messages/${sent.body.id}/reactions/${encodeURIComponent('👍')}/@me`,
          )
        ).status,
      ).toBe(204);
      await waitFor(() => events.some((e) => e.envelope.event === 'MESSAGE_REACTION_ADD'));
      expect(
        events.find((e) => e.envelope.event === 'MESSAGE_REACTION_ADD')?.envelope.visibleIn,
      ).toBe(general);
    });

    it('takes the channel’s slowmode, counted in the thread', async () => {
      const channel = await newChannel('slow');
      expect(
        (await asAna('PATCH', `/api/v1/channels/${channel}`, { rateLimitPerUser: 60 })).status,
      ).toBe(200);
      const { thread } = await openFromMessage(asAna, channel, 'Slow thread');
      expect((await post(asLuis, thread.body.id, 'one')).status).toBe(201);
      const two = await post(asLuis, thread.body.id, 'two');
      expect(two.status).toBe(429);
      expect(two.body.code).toBe(ErrorCode.SLOWMODE_ACTIVE);
      await valkey.del(...(await valkey.keys(`rl:slowmode:*:${luis.id}`)));
    });
  });

  describe('a standalone thread', () => {
    it('has its own id and leaves its notice in the channel', async () => {
      events.length = 0;
      const created = await asLuis<Thread & WithError>(
        'POST',
        `/api/v1/channels/${general}/threads`,
        {
          name: '  Off   topic  ',
        },
      );
      expect(created.status).toBe(201);
      expect(created.body.name).toBe('Off topic');
      expect(created.body.lastMessageId).toBe(created.body.id);
      expect(await followers(created.body.id)).toEqual([luis.id]);

      const page = await asAna<Message[]>('GET', `/api/v1/channels/${general}/messages?limit=1`);
      const notice = page.body[0];
      expect(notice).toMatchObject({
        type: 'thread_created',
        content: 'Off topic',
        replyToId: created.body.id,
        author: { id: luis.id },
      });
      await waitFor(() =>
        events.some(
          (e) =>
            e.envelope.event === 'MESSAGE_CREATE' && e.envelope.data['type'] === 'thread_created',
        ),
      );
    });
  });

  describe('permissions (the channel’s)', () => {
    it('without CREATE_THREADS in the channel nobody opens one there', async () => {
      const channel = await newChannel('no-threads');
      await overwrite(channel, everyoneRole, 0n, Permission.CREATE_THREADS);
      const starter = await post(asLuis, channel, 'x');
      const denied = await asLuis(
        'POST',
        `/api/v1/channels/${channel}/messages/${starter.body.id}/threads`,
        { name: 'No' },
      );
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      expect(
        (await asLuis('POST', `/api/v1/channels/${channel}/threads`, { name: 'No' })).status,
      ).toBe(403);
      // The owner can.
      expect(
        (await asAna('POST', `/api/v1/channels/${channel}/threads`, { name: 'Yes' })).status,
      ).toBe(201);
    });

    it('writing is SEND_MESSAGES_IN_THREADS: a closed channel can keep its threads open', async () => {
      const channel = await newChannel('announcements');
      const { thread } = await openFromMessage(asAna, channel, 'Comments');
      await overwrite(channel, everyoneRole, 0n, Permission.SEND_MESSAGES);
      expect((await post(asLuis, channel, 'in the channel')).status).toBe(403);
      expect((await post(asLuis, thread.body.id, 'in its thread')).status).toBe(201);

      await overwrite(channel, everyoneRole, 0n, Permission.SEND_MESSAGES_IN_THREADS);
      expect((await post(asLuis, thread.body.id, 'not any more')).status).toBe(403);
    });

    it('whoever doesn’t see the channel doesn’t see its threads, also through its category', async () => {
      const category = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'category',
          name: 'staff',
        })
      ).body.id;
      const channel = await newChannel('mods', category);
      const { thread } = await openFromMessage(asAna, channel, 'Private');
      expect((await asCarla('GET', `/api/v1/channels/${thread.body.id}/messages`)).status).toBe(
        200,
      );

      // The category closed to Carla closes the channel and its threads.
      await overwrite(category, carla.id, 0n, Permission.VIEW_CHANNEL);
      const hidden = await asCarla('GET', `/api/v1/channels/${thread.body.id}/messages`);
      expect(hidden.status).toBe(404);
      expect(hidden.body.code).toBe(ErrorCode.UNKNOWN_CHANNEL);
      expect((await post(asCarla, thread.body.id, 'x')).status).toBe(404);
      expect((await asCarla('GET', `/api/v1/channels/${channel}/threads?active=true`)).status).toBe(
        404,
      );
      // An overwrite on the channel gives it back, threads included.
      await overwrite(channel, carla.id, Permission.VIEW_CHANNEL, 0n);
      expect((await asCarla('GET', `/api/v1/channels/${thread.body.id}/messages`)).status).toBe(
        200,
      );
    });

    it('a thread has no overwrites nor invites of its own, and isn’t muted on its own', async () => {
      const { thread } = await openFromMessage(asAna, general, 'Own nothing');
      const id = thread.body.id;
      expect((await asAna('GET', `/api/v1/channels/${id}/permissions`)).status).toBe(404);
      expect(
        (
          await asAna('PUT', `/api/v1/channels/${id}/permissions/${everyoneRole}`, {
            targetType: 'role',
            allow: '0',
            deny: '1',
          })
        ).status,
      ).toBe(404);
      expect((await asAna('POST', `/api/v1/channels/${id}/invites`, {})).status).toBe(404);
    });

    it('someone timed out can’t write in a thread', async () => {
      const { thread } = await openFromMessage(asAna, general, 'Timeouts');
      const timedOut = await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/timeout`, {
        seconds: 60,
      });
      expect(timedOut.status).toBeLessThan(300);
      const denied = await post(asLuis, thread.body.id, 'x');
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe(ErrorCode.MEMBER_TIMED_OUT);
      expect(
        (await asAna('DELETE', `/api/v1/guilds/${server}/members/${luis.id}/timeout`)).status,
      ).toBeLessThan(300);
      expect((await post(asLuis, thread.body.id, 'back')).status).toBe(201);
    });
  });

  describe('moderating', () => {
    it('locking: MANAGE_THREADS locks, and then only it writes', async () => {
      const { thread } = await openFromMessage(asLuis, general, 'Lockable');
      const id = thread.body.id;
      // Luis opened it, but locking isn't his.
      const notHis = await asLuis('PATCH', `/api/v1/channels/${id}`, { locked: true });
      expect(notHis.status).toBe(403);

      events.length = 0;
      const locked = await asAna<Thread>('PATCH', `/api/v1/channels/${id}`, { locked: true });
      expect(locked.status).toBe(200);
      expect(locked.body.locked).toBe(true);
      await waitFor(() => events.some((e) => e.envelope.event === 'THREAD_UPDATE'));
      expect(events.find((e) => e.envelope.event === 'THREAD_UPDATE')?.envelope.visibleIn).toBe(
        general,
      );

      const blocked = await post(asLuis, id, 'can I?');
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe(ErrorCode.THREAD_LOCKED);
      // Nor renamed by its owner while locked.
      expect((await asLuis('PATCH', `/api/v1/channels/${id}`, { name: 'Mine' })).status).toBe(403);
      expect((await post(asAna, id, 'moderator here')).status).toBe(201);

      expect((await asAna('PATCH', `/api/v1/channels/${id}`, { locked: false })).status).toBe(200);
      expect((await post(asLuis, id, 'thanks')).status).toBe(201);

      const [log] = await db
        .select({ action: schema.auditLogs.action, changes: schema.auditLogs.changes })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.targetId, BigInt(id)),
            eq(schema.auditLogs.action, 'thread_update'),
          ),
        )
        .limit(1);
      expect(log?.action).toBe('thread_update');
    });

    it('renaming: its owner or MANAGE_THREADS, not anyone else', async () => {
      const { thread } = await openFromMessage(asLuis, general, 'Old name');
      const id = thread.body.id;
      const renamed = await asLuis<Thread>('PATCH', `/api/v1/channels/${id}`, { name: 'New name' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.name).toBe('New name');
      expect((await asCarla('PATCH', `/api/v1/channels/${id}`, { name: 'Carla’s' })).status).toBe(
        403,
      );
      expect((await asAna('PATCH', `/api/v1/channels/${id}`, { name: 'Owner’s' })).status).toBe(
        200,
      );
      // A thread isn't moved nor given a topic: only its name and `locked`.
      expect((await asAna('PATCH', `/api/v1/channels/${id}`, {})).status).toBe(400);
    });

    it('deleting: MANAGE_THREADS; the thread goes and its message loses the mark', async () => {
      const { starter, thread } = await openFromMessage(asLuis, general, 'To delete');
      const id = thread.body.id;
      expect((await post(asLuis, id, 'reply')).status).toBe(201);
      expect((await asLuis('DELETE', `/api/v1/channels/${id}`)).status).toBe(403);

      events.length = 0;
      expect((await asAna('DELETE', `/api/v1/channels/${id}`)).status).toBe(204);
      expect(await threadRow(id)).toBeUndefined();
      expect(await followers(id)).toEqual([]);
      const message = await read(general, starter.id);
      expect(message).toBeDefined();
      expect((message?.flags ?? 0) & MessageFlag.HAS_THREAD).toBe(0);
      expect(message?.thread).toBeUndefined();
      expect((await asLuis('GET', `/api/v1/channels/${id}/messages`)).status).toBe(404);
      await waitFor(() => events.some((e) => e.envelope.event === 'THREAD_DELETE'));
      const deleted = events.find((e) => e.envelope.event === 'THREAD_DELETE');
      expect(deleted?.envelope.data).toEqual({ id, guildId: server, parentId: general });
      expect(deleted?.envelope.visibleIn).toBe(general);
      const [log] = await db
        .select({ action: schema.auditLogs.action })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.targetId, BigInt(id)),
            eq(schema.auditLogs.action, 'thread_delete'),
          ),
        )
        .limit(1);
      expect(log?.action).toBe('thread_delete');
    });

    it('deleting a channel deletes its threads', async () => {
      const channel = await newChannel('doomed');
      const { thread } = await openFromMessage(asAna, channel, 'Goes with it');
      expect((await asAna('DELETE', `/api/v1/channels/${channel}`)).status).toBe(204);
      expect(await threadRow(thread.body.id)).toBeUndefined();
    });
  });

  describe('following', () => {
    it('a followed thread a message brings back after 7 days is told to its followers who see it', async () => {
      const channel = await newChannel('revive');
      const created = await asAna<Thread>('POST', `/api/v1/channels/${channel}/threads`, {
        name: 'Asleep',
      });
      const id = created.body.id;
      expect((await asLuis('PUT', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
      expect((await asCarla('PUT', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 8 * DAY) })
        .where(eq(schema.channels.id, BigInt(id)));
      // Carla no longer sees the channel (this also drops the stored accesses).
      await overwrite(channel, carla.id, 0n, Permission.VIEW_CHANNEL);
      events.length = 0;

      const sent = await post(asLuis, id, 'Back to life');
      expect(sent.status).toBe(201);
      const revivedFor = (userId: string) =>
        events.filter(
          (e) =>
            e.channel === `user:${userId}` &&
            e.envelope.event === 'THREAD_MEMBER_UPDATE' &&
            e.envelope.data['threadId'] === id &&
            e.envelope.data['revived'] === true,
        );
      await waitFor(() => revivedFor(ana.id).length === 1 && revivedFor(luis.id).length === 1);
      const [toAna] = revivedFor(ana.id);
      expect(toAna?.envelope.data).toMatchObject({
        following: true,
        parentId: channel,
        thread: { id, name: 'Asleep', lastMessageId: sent.body.id, following: true },
      });
      // Whoever lost the channel isn't told (it would name the thread).
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(revivedFor(carla.id)).toHaveLength(0);

      // Active again: the next message isn't a revival.
      expect((await post(asAna, id, 'And again')).status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(revivedFor(ana.id)).toHaveLength(1);
    });

    it('follow and unfollow, told to your sessions', async () => {
      const { thread } = await openFromMessage(asAna, general, 'Follow me');
      const id = thread.body.id;
      events.length = 0;
      expect((await asCarla('PUT', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
      expect(await followers(id)).toContain(carla.id);
      await waitFor(() =>
        events.some(
          (e) =>
            e.channel === `user:${carla.id}` &&
            e.envelope.event === 'THREAD_MEMBER_UPDATE' &&
            e.envelope.data['threadId'] === id &&
            e.envelope.data['following'] === true,
        ),
      );
      expect((await asCarla('DELETE', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
      expect(await followers(id)).not.toContain(carla.id);
      // Repeating changes nothing.
      expect((await asCarla('DELETE', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
    });
  });

  describe('the lists', () => {
    it('active and inactive (7 days without messages), by cursor, and a message brings one back', async () => {
      const channel = await newChannel('lists');
      const threads: string[] = [];
      for (const name of ['A', 'B', 'C']) {
        const created = await asAna<Thread>('POST', `/api/v1/channels/${channel}/threads`, {
          name,
        });
        threads.push(created.body.id);
      }
      const [a, b, c] = threads as [string, string, string];
      // B and C, quiet for 8 and 9 days.
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 8 * DAY) })
        .where(eq(schema.channels.id, BigInt(b)));
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 9 * DAY) })
        .where(eq(schema.channels.id, BigInt(c)));

      const active = await asLuis<ThreadList>(
        'GET',
        `/api/v1/channels/${channel}/threads?active=true`,
      );
      expect(active.status).toBe(200);
      expect(active.body.threads.map((t) => t.id)).toEqual([a]);
      expect(active.body.threads[0]?.following).toBe(false);

      const first = await asLuis<ThreadList>('GET', `/api/v1/channels/${channel}/threads?limit=1`);
      expect(first.body.threads.map((t) => t.id)).toEqual([b]);
      expect(first.body.hasMore).toBe(true);
      const second = await asLuis<ThreadList>(
        'GET',
        `/api/v1/channels/${channel}/threads?limit=1&before=${first.body.threads[0]?.lastMessageId ?? ''}`,
      );
      expect(second.body.threads.map((t) => t.id)).toEqual([c]);
      expect(second.body.hasMore).toBe(false);

      // Someone writes in B: it's active again, the newest.
      expect((await post(asLuis, b, 'back')).status).toBe(201);
      const again = await asLuis<ThreadList>(
        'GET',
        `/api/v1/channels/${channel}/threads?active=true`,
      );
      expect(again.body.threads.map((t) => t.id)).toEqual([b, a]);
      expect(again.body.threads[0]?.following).toBe(true);
    });

    it('a server’s channel list never has a thread', async () => {
      const { thread } = await openFromMessage(asAna, general, 'Not a channel');
      const view = await serverFor(db, BigInt(server), BigInt(ana.id));
      expect(view?.channels.some((channel) => channel.type === ('thread' as string))).toBe(false);
      expect(view?.channels.some((channel) => channel.id === thread.body.id)).toBe(false);
      const data = await loadServers(db, [BigInt(server)]);
      expect(data.get(server)?.channels.some((channel) => channel.type === 'thread')).toBe(false);
    });
  });

  describe('the READY', () => {
    it('brings the active threads you follow, only of channels you see, with their read state', async () => {
      const visible = await openFromMessage(asLuis, general, 'Visible');
      const channel = await newChannel('secret');
      const hidden = await openFromMessage(asAna, channel, 'Hidden');
      const old = await openFromMessage(asAna, general, 'Old');
      for (const id of [visible.thread.body.id, hidden.thread.body.id, old.thread.body.id]) {
        expect((await asCarla('PUT', `/api/v1/channels/${id}/members/@me`)).status).toBe(204);
      }
      await overwrite(channel, carla.id, 0n, Permission.VIEW_CHANNEL);
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 8 * DAY) })
        .where(eq(schema.channels.id, BigInt(old.thread.body.id)));

      const followed = await followedThreadsOf(db, BigInt(carla.id), [BigInt(server)]);
      const ids = (followed.get(server) ?? []).map((entry) => entry.row.id.toString());
      expect(ids).toContain(visible.thread.body.id);
      expect(ids).toContain(hidden.thread.body.id);
      expect(ids).not.toContain(old.thread.body.id);

      const [data, records] = await Promise.all([
        loadServers(db, [BigInt(server)]),
        loadMemberRecords(db, [BigInt(server)], [BigInt(carla.id)]),
      ]);
      const serverData = data.get(server);
      const record = records.get(memberRecordKey(server, carla.id));
      expect(serverData && record).toBeTruthy();
      if (!serverData || !record) return;
      const view = serverViewFor(serverData, carla.id, record, followed.get(server) ?? []);
      const inView = (view?.threads ?? []).map((thread) => thread.id);
      expect(inView).toContain(visible.thread.body.id);
      expect(inView).not.toContain(hidden.thread.body.id);
      expect(view?.threads?.every((thread) => thread.following === true)).toBe(true);
    });
  });

  describe('the search', () => {
    it('finds what’s written in threads and says in which', async () => {
      const word = `zq${Math.random().toString(36).slice(2, 9)}`;
      const { thread } = await openFromMessage(asAna, general, 'Searchable');
      expect((await post(asLuis, thread.body.id, `the word ${word}`)).status).toBe(201);
      const result = await asCarla<SearchResult>(
        'GET',
        `/api/v1/guilds/${server}/messages/search?content=${word}`,
      );
      expect(result.status).toBe(200);
      expect(result.body.messages.map((m) => m.channelId)).toEqual([thread.body.id]);
      expect(result.body.threads?.map((t) => [t.id, t.parentId, t.name])).toEqual([
        [thread.body.id, general, 'Searchable'],
      ]);
      // Filtering by the channel includes its threads.
      const inChannel = await asCarla<SearchResult>(
        'GET',
        `/api/v1/guilds/${server}/messages/search?content=${word}&channelId=${general}`,
      );
      expect(inChannel.body.messages).toHaveLength(1);
    });
  });

  describe('the caps', () => {
    it('opening threads: 10 every 10 minutes per person', async () => {
      const channel = await newChannel('bucket');
      for (let i = 0; i < 10; i++) {
        expect(
          (await asLuis('POST', `/api/v1/channels/${channel}/threads`, { name: `T${String(i)}` }))
            .status,
        ).toBe(201);
      }
      const eleventh = await asLuis('POST', `/api/v1/channels/${channel}/threads`, { name: 'T10' });
      expect(eleventh.status).toBe(429);
      expect(eleventh.body.code).toBe(ErrorCode.RATE_LIMITED);
    });

    it('1000 active threads per server; the inactive ones don’t count', async () => {
      const channel = await newChannel('crowded');
      // Up to the cap, counting the active ones the other tests left.
      const [active] = await sql<{ n: number }[]>`
        select count(*)::int as n from channels
        where guild_id = ${server} and type = 'thread'
          and last_message_id >= ${fromTimestamp(Date.now() - 7 * DAY).toString()}`;
      const ids = Array.from({ length: MAX_ACTIVE_THREADS_PER_GUILD - (active?.n ?? 0) }, () =>
        generate(),
      );
      await db.insert(schema.channels).values(
        ids.map((id) => ({
          id,
          guildId: BigInt(server),
          type: 'thread' as const,
          name: 'filler',
          parentId: BigInt(channel),
          messageCount: 0,
          lastMessageId: id,
        })),
      );
      try {
        const full = await asAna('POST', `/api/v1/channels/${channel}/threads`, {
          name: 'One more',
        });
        expect(full.status).toBe(400);
        expect(full.body.code).toBe(ErrorCode.THREAD_LIMIT_REACHED);
        // A few go quiet: there's room again.
        await db
          .update(schema.channels)
          .set({ lastMessageId: fromTimestamp(Date.now() - 8 * DAY) })
          .where(inArray(schema.channels.id, ids.slice(0, 5)));
        expect(
          (await asAna('POST', `/api/v1/channels/${channel}/threads`, { name: 'One more' })).status,
        ).toBe(201);
      } finally {
        await db.delete(schema.channels).where(inArray(schema.channels.id, ids));
      }
    });

    it('threads don’t count towards the plan’s channels', async () => {
      const [tally] = await sql<{ n: number }[]>`
        select count(*)::int as n from channels
        where guild_id = ${server} and type <> 'thread'`;
      const [threads] = await sql<{ n: number }[]>`
        select count(*)::int as n from channels where guild_id = ${server} and type = 'thread'`;
      expect(threads?.n ?? 0).toBeGreaterThan(0);
      expect(tally?.n ?? 0).toBeLessThan(50);
      expect((await newChannel('still-room')).length).toBeGreaterThan(0);
    });
  });
});
