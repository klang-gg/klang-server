import { eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, Permission, VOICE_KEYS, type VoiceState } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';
import { sweepVoiceStatuses } from './voice-status.js';

/**
 * A voice channel's status (docs/05, voice channel status) against the real API (the one
 * in `.env`): who sets it (inside and able to speak, or with `MANAGE_CHANNELS`), that it
 * doesn't exist in a DM or a text channel, that AutoMod stops it with its keyword rules, the
 * length and the lines, that the event carries the channel (and that's why the gateway filters
 * it by `VIEW_CHANNEL`) and that it's deleted by itself when the channel empties, through the
 * API or through the sweep.
 *
 * Who is in voice is recorded in Valkey as the gateway would do it (the server's hash), and
 * removed at the end: nothing these tests didn't create is touched.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface ApiResponse {
  readonly status: number;
  readonly body: {
    readonly code?: number;
    readonly status?: string | null;
    readonly details?: Record<string, unknown>;
  } | null;
}
interface Server {
  readonly id: string;
  readonly channels: { id: string; type: string; voiceStatus?: string }[];
  readonly roles: { id: string; isEveryone: boolean }[];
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
      username: `ev${suffix}`,
      displayName: 'Estado',
      email: `ev${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  const me = (await registration.json()) as { id: string };
  return { cookie, id: me.id };
}

function asUser(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as ApiResponse['body'],
    };
  };
}

/** Records someone in a voice channel, like the gateway (the server's hash). */
async function joinVoice(guildId: string, channelId: string, userId: string, mute = false) {
  const state = {
    guildId,
    channelId,
    userId,
    sessionId: `prueba-${userId}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    mute,
    deaf: false,
    user: { id: userId, username: `u${userId}`, displayName: 'Estado' },
    channelSince: new Date().toISOString(),
  } as unknown as VoiceState;
  await valkey.hset(VOICE_KEYS.guild(guildId), userId, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(userId), guildId);
}

async function leaveVoice(guildId: string, userId: string) {
  await valkey.hdel(VOICE_KEYS.guild(guildId), userId);
  await valkey.del(VOICE_KEYS.user(userId));
}

async function stored(channelId: string): Promise<string | null> {
  const [row] = await db
    .select({ voiceStatus: schema.channels.voiceStatus })
    .from(schema.channels)
    .where(eq(schema.channels.id, BigInt(channelId)))
    .limit(1);
  return row?.voiceStatus ?? null;
}

/** What is published on the server's Valkey channel, to see what reaches the gateway. */
async function listen(guildId: string) {
  const subscriber = valkey.duplicate();
  const received: { event: string; data: Record<string, unknown> }[] = [];
  subscriber.on('message', (_channel: string, message: string) => {
    received.push(JSON.parse(message) as (typeof received)[number]);
  });
  await subscriber.subscribe(`guild:${guildId}`);
  return {
    statuses: () => received.filter((r) => r.event === GatewayEvent.VOICE_CHANNEL_STATUS_UPDATE),
    close: () => subscriber.quit(),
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

async function clearRateLimits(): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', 'rl:voice-status*', 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await valkey.del(...keys);
  } while (cursor !== '0');
}

describe('voice channel status', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let asAna: ReturnType<typeof asUser>;
  let asLuis: ReturnType<typeof asUser>;
  let asEva: ReturnType<typeof asUser>;
  let server: Server;
  let general: string;
  let chat: string;
  let privateRoom: string;
  const setIn = (who: ReturnType<typeof asUser>, channel: string, status: unknown) =>
    who('PUT', `/api/v1/channels/${channel}/voice-status`, { status });

  beforeAll(async () => {
    [ana, luis, eva] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = asUser(ana);
    asLuis = asUser(luis);
    asEva = asUser(eva);
    server = (await asAna('POST', '/api/v1/guilds', { name: 'Estados' })).body as unknown as Server;
    general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    const create = async (name: string) =>
      (
        (
          await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
            type: 'voice',
            name,
          })
        ).body as unknown as { id: string }
      ).id;
    chat = await create('Charla');
    privateRoom = await create('Privada');
    // Luis and Eva join through an invite; Eva doesn't see the private room.
    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {}))
      .body as unknown as { code: string };
    expect((await asLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    expect((await asEva('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${privateRoom}/permissions/${eva.id}`, {
          targetType: 'member',
          allow: '0',
          deny: Permission.VIEW_CHANNEL.toString(),
        })
      ).status,
    ).toBe(204);
  }, 30_000);

  beforeEach(async () => {
    await clearRateLimits();
    for (const who of [ana, luis, eva]) await leaveVoice(server.id, who.id);
    await db
      .update(schema.channels)
      .set({ voiceStatus: null })
      .where(eq(schema.channels.guildId, BigInt(server.id)));
  });

  afterAll(async () => {
    for (const who of [ana, luis, eva]) await leaveVoice(server.id, who.id);
    await clearRateLimits();
    await asAna('DELETE', `/api/v1/guilds/${server.id}`);
  });

  it('being inside and able to speak, it is set (trimmed) and stays stored', async () => {
    await joinVoice(server.id, chat, luis.id);
    const listener = await listen(server.id);
    const set = await setIn(asLuis, chat, '  Ranked, no molestar  ');
    expect(set.status).toBe(200);
    expect(set.body?.status).toBe('Ranked, no molestar');
    expect(await stored(chat)).toBe('Ranked, no molestar');

    // The event carries the server and the channel: the gateway fans it out filtering by VIEW_CHANNEL.
    const [event] = await until(() =>
      listener.statuses().length > 0 ? listener.statuses() : null,
    );
    expect(event?.data).toEqual({
      guildId: server.id,
      channelId: chat,
      status: 'Ranked, no molestar',
    });
    await listener.close();

    // And it travels with the channel in the server view, also for whoever isn't inside.
    const view = (await asEva('GET', `/api/v1/guilds/${server.id}`)).body as unknown as Server;
    expect(view.channels.find((c) => c.id === chat)?.voiceStatus).toBe('Ranked, no molestar');

    // It goes to the audit log, with the before and the after.
    const auditLog = (await asAna('GET', `/api/v1/guilds/${server.id}/audit-logs`))
      .body as unknown as { action: string; targetId: string; changes: unknown }[];
    const row = auditLog.find((f) => f.action === 'voice_channel_status_update');
    expect(row?.targetId).toBe(chat);
    expect(row?.changes).toMatchObject({ status: { before: null, after: 'Ranked, no molestar' } });
  });

  it('it cannot be set from outside, nor without SPEAK, nor when muted by a moderator', async () => {
    await joinVoice(server.id, chat, eva.id);
    // Luis isn't inside (Eva is, so the channel isn't empty).
    const outside = await setIn(asLuis, chat, 'hola');
    expect(outside.status).toBe(403);
    expect(outside.body?.code).toBe(ErrorCode.MISSING_PERMISSIONS);

    // Inside, but muted by a moderator.
    await joinVoice(server.id, chat, luis.id, true);
    expect((await setIn(asLuis, chat, 'hola')).status).toBe(403);

    // Inside and without SPEAK in that channel.
    await joinVoice(server.id, chat, luis.id);
    await asAna('PUT', `/api/v1/channels/${chat}/permissions/${luis.id}`, {
      targetType: 'member',
      allow: '0',
      deny: Permission.SPEAK.toString(),
    });
    expect((await setIn(asLuis, chat, 'hola')).status).toBe(403);
    await asAna('DELETE', `/api/v1/channels/${chat}/permissions/${luis.id}`);
    expect((await setIn(asLuis, chat, 'hola')).status).toBe(200);
    expect(await stored(chat)).toBe('hola');
  });

  it('with MANAGE_CHANNELS it is set without being inside, but not on an empty channel', async () => {
    const empty = await setIn(asAna, chat, 'Viendo la final');
    expect(empty.status).toBe(409);
    expect(empty.body?.code).toBe(ErrorCode.VOICE_CHANNEL_EMPTY);

    await joinVoice(server.id, chat, luis.id);
    expect((await setIn(asAna, chat, 'Viendo la final')).status).toBe(200);
    expect(await stored(chat)).toBe('Viendo la final');

    // Removing it (with null or empty) is always possible, also with the channel empty.
    await leaveVoice(server.id, luis.id);
    const removed = await setIn(asAna, chat, '');
    expect(removed.status).toBe(200);
    expect(removed.body?.status).toBeNull();
    expect(await stored(chat)).toBeNull();
  });

  it('AutoMod stops it with its keyword rules, and only with those', async () => {
    const rule = await asAna('POST', `/api/v1/guilds/${server.id}/automod/rules`, {
      name: 'Palabrotas',
      type: 'keyword',
      config: { keywords: ['tonto'], allow: [] },
      actions: [{ type: 'block' }],
      exemptRoleIds: [],
      exemptChannelIds: [],
    });
    expect(rule.status).toBe(201);
    const links = await asAna('POST', `/api/v1/guilds/${server.id}/automod/rules`, {
      name: 'Sin enlaces',
      type: 'links',
      config: { allowedDomains: [] },
      actions: [{ type: 'block' }],
      exemptRoleIds: [],
      exemptChannelIds: [],
    });
    expect(links.status).toBe(201);
    await joinVoice(server.id, chat, luis.id);

    const stopped = await setIn(asLuis, chat, 'el tonto del pueblo');
    expect(stopped.status).toBe(403);
    expect(stopped.body?.code).toBe(ErrorCode.AUTOMOD_BLOCKED);
    expect(stopped.body?.details?.['automod']).toMatchObject({
      ruleName: 'Palabrotas',
      ruleType: 'keyword',
    });
    expect(await stored(chat)).toBeNull();

    // A link doesn't stop it: in the status it isn't clickable, and the links rule doesn't look at it.
    expect((await setIn(asLuis, chat, 'mirad https://ejemplo.com')).status).toBe(200);

    // The owner isn't checked, as in messages.
    expect((await setIn(asAna, chat, 'el tonto del pueblo')).status).toBe(200);

    // The block stays in the audit log, with the text in `status` and not in `message`.
    const auditEntry = await until(async () => {
      const rows = (await asAna('GET', `/api/v1/guilds/${server.id}/audit-logs`))
        .body as unknown as { action: string; changes: Record<string, unknown> }[];
      return rows.find((f) => f.action === 'automod_block');
    });
    expect(auditEntry.changes['status']).toMatchObject({
      after: { content: 'el tonto del pueblo' },
    });
    expect(auditEntry.changes['message']).toBeUndefined();

    for (const id of [rule, links].map((r) => (r.body as unknown as { id: string }).id)) {
      await asAna('DELETE', `/api/v1/guilds/${server.id}/automod/rules/${id}`);
    }
  });

  it('one line of 100 at most', async () => {
    await joinVoice(server.id, chat, luis.id);
    expect((await setIn(asLuis, chat, 'a'.repeat(100))).status).toBe(200);
    const long = await setIn(asLuis, chat, 'a'.repeat(101));
    expect(long.status).toBe(400);
    expect(long.body?.code).toBe(ErrorCode.INVALID_BODY);
    expect((await setIn(asLuis, chat, 'dos\nlíneas')).status).toBe(400);
    expect((await setIn(asLuis, chat, 42)).status).toBe(400);
    expect(await stored(chat)).toBe('a'.repeat(100));
  });

  it('neither in a DM, nor in a text channel, nor in one that cannot be seen', async () => {
    const dm = (await asLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] }))
      .body as unknown as { channelId: string; guildId: string };
    await joinVoice(dm.guildId, dm.channelId, luis.id);
    expect((await setIn(asLuis, dm.channelId, 'hola')).status).toBe(404);
    await leaveVoice(dm.guildId, luis.id);

    expect((await setIn(asAna, general, 'hola')).status).toBe(404);

    // Eva doesn't see the private room: for her it doesn't exist, neither the status nor the channel.
    await joinVoice(server.id, privateRoom, luis.id);
    expect((await setIn(asLuis, privateRoom, 'secreto')).status).toBe(200);
    const evaOnPrivate = await setIn(asEva, privateRoom, 'hola');
    expect(evaOnPrivate.status).toBe(404);
    expect(evaOnPrivate.body?.code).toBe(ErrorCode.UNKNOWN_CHANNEL);
    const view = (await asEva('GET', `/api/v1/guilds/${server.id}`)).body as unknown as Server;
    expect(view.channels.some((c) => c.id === privateRoom)).toBe(false);
    expect(JSON.stringify(view)).not.toContain('secreto');
  });

  it('it is deleted by itself when the channel empties: disconnecting the last one removes it and announces it', async () => {
    await joinVoice(server.id, chat, luis.id);
    await joinVoice(server.id, chat, eva.id);
    expect((await setIn(asLuis, chat, 'Ranked')).status).toBe(200);
    const statusChanges = async () =>
      (
        (await asAna('GET', `/api/v1/guilds/${server.id}/audit-logs`)).body as unknown as {
          action: string;
        }[]
      ).filter((f) => f.action === 'voice_channel_status_update').length;
    const recorded = await statusChanges();
    const listener = await listen(server.id);

    // Luis remains: the status stays.
    expect(
      (
        await asAna('PATCH', `/api/v1/guilds/${server.id}/voice-states/${eva.id}`, {
          channelId: null,
        })
      ).status,
    ).toBe(204);
    expect(await stored(chat)).toBe('Ranked');

    // The last one leaves: it goes with the call, and it's announced with `status: null`.
    expect(
      (
        await asAna('PATCH', `/api/v1/guilds/${server.id}/voice-states/${luis.id}`, {
          channelId: null,
        })
      ).status,
    ).toBe(204);
    expect(await stored(chat)).toBeNull();
    const event = await until(() =>
      listener.statuses().find((e) => e.data['channelId'] === chat && e.data['status'] === null),
    );
    expect(event.data).toEqual({ guildId: server.id, channelId: chat, status: null });
    await listener.close();
    // And the automatic deletion doesn't go to the audit log: nobody did it.
    expect(await statusChanges()).toBe(recorded);
  });

  it('when the gateway reports the last one has left, one API removes it and announces it', async () => {
    await joinVoice(server.id, chat, luis.id);
    expect((await setIn(asLuis, chat, 'Hasta luego')).status).toBe(200);
    expect(await valkey.sismember(VOICE_KEYS.withStatus, chat)).toBe(1);
    const listener = await listen(server.id);

    // What the gateway does in `sacar`: out of the hash, SREM of the hint and the notice.
    await leaveVoice(server.id, luis.id);
    expect(await valkey.srem(VOICE_KEYS.withStatus, chat)).toBe(1);
    await valkey.publish(
      VOICE_KEYS.emptied,
      JSON.stringify({ guildId: server.id, channelId: chat }),
    );

    const event = await until(() =>
      listener.statuses().find((e) => e.data['channelId'] === chat && e.data['status'] === null),
    );
    expect(event.data).toEqual({ guildId: server.id, channelId: chat, status: null });
    expect(await stored(chat)).toBeNull();
    // A repeated notice (it reaches every API) doesn't emit again.
    await valkey.publish(
      VOICE_KEYS.emptied,
      JSON.stringify({ guildId: server.id, channelId: chat }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(listener.statuses().filter((e) => e.data['channelId'] === chat)).toHaveLength(1);
    await listener.close();
  });

  it('if someone joined while the notice was arriving, the status stays', async () => {
    await joinVoice(server.id, privateRoom, ana.id);
    expect((await setIn(asAna, privateRoom, 'Sigo aquí')).status).toBe(200);
    // The lock from an earlier notice for that channel, gone: this test doesn't depend on the order.
    await valkey.del(`voice-status:empty:${privateRoom}`);
    await valkey.publish(
      VOICE_KEYS.emptied,
      JSON.stringify({ guildId: server.id, channelId: privateRoom }),
    );
    // Wait until some API takes the lock: it's the sign that it has handled it.
    await until(async () =>
      (await valkey.exists(`voice-status:empty:${privateRoom}`)) === 1 ? true : null,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await stored(privateRoom)).toBe('Sigo aquí');

    // A notice that isn't what's expected does nothing (nor breaks the listener).
    await valkey.publish(VOICE_KEYS.emptied, 'esto no es json');
    await valkey.publish(
      VOICE_KEYS.emptied,
      JSON.stringify({ guildId: 'x', channelId: privateRoom }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await stored(privateRoom)).toBe('Sigo aquí');
  });

  it('the sweep removes the status of a channel that emptied without anyone reporting it', async () => {
    await joinVoice(server.id, chat, luis.id);
    expect((await setIn(asLuis, chat, 'Sin aviso')).status).toBe(200);
    // As if the gateway had crashed: the voice state disappears and nobody removes anything.
    await leaveVoice(server.id, luis.id);
    // In the private room there's still someone (Ana): its status isn't touched.
    await joinVoice(server.id, privateRoom, ana.id);
    expect((await setIn(asAna, privateRoom, 'Con gente')).status).toBe(200);
    await valkey.srem(VOICE_KEYS.withStatus, privateRoom);

    const listener = await listen(server.id);
    expect(await sweepVoiceStatuses()).toBeGreaterThanOrEqual(1);
    expect(await stored(chat)).toBeNull();
    expect(await stored(privateRoom)).toBe('Con gente');
    await until(() =>
      listener.statuses().find((e) => e.data['channelId'] === chat && e.data['status'] === null),
    );
    await listener.close();
    // The one with people is recorded again in the gateway's hint.
    expect(await valkey.sismember(VOICE_KEYS.withStatus, privateRoom)).toBe(1);
  });

  it('the same again neither writes nor notifies, and there is a limit per person and channel', async () => {
    await joinVoice(server.id, chat, luis.id);
    expect((await setIn(asLuis, chat, 'Uno')).status).toBe(200);
    const listener = await listen(server.id);
    expect((await setIn(asLuis, chat, 'Uno')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(listener.statuses()).toHaveLength(0);
    await listener.close();

    // Ten every five minutes (two already spent above).
    const responses = [];
    for (let i = 0; i < 9; i++) responses.push((await setIn(asLuis, chat, `n${String(i)}`)).status);
    expect(responses.slice(0, 8).every((s) => s === 200)).toBe(true);
    expect(responses.at(-1)).toBe(429);
    // In another channel, Luis has his own quota.
    await joinVoice(server.id, privateRoom, luis.id);
    expect((await setIn(asLuis, privateRoom, 'otro')).status).toBe(200);
  });
});
