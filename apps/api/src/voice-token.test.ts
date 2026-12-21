import { eq, inArray, schema } from '@klang/db';
import { CALL_KEYS, ErrorCode, VOICE_KEYS, generate, type VoiceState } from '@klang/shared';
import { TrackSource } from 'livekit-server-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';
import { roomPermission } from './voice.js';

/**
 * The LiveKit token with end-to-end encryption of calls (docs/05): it carries
 * `canPublishData` (to share the keys between clients) and still honours what a moderator
 * set; an older client, which doesn't request the token with `e2ee: true`, gets
 * `CLIENT_OUTDATED`.
 *
 * Against the real API (the one in `.env`). Who is in voice is written to Valkey as the
 * gateway would, and removed at the end: nothing these tests didn't create is touched.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface ApiResult {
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
  // With an account: an anonymous one can't create servers.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `tv${suffix}`,
      displayName: 'Cifrado',
      email: `tv${suffix}@ejemplo.com`,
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
  return async (method: string, path: string, body?: unknown): Promise<ApiResult> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

/** Puts someone in a voice channel, like the gateway, with whatever a moderator set on them. */
async function joinVoice(
  guildId: string,
  channelId: string,
  userId: string,
  { mute = false, deaf = false } = {},
) {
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
    deaf,
    user: { id: userId, username: `u${userId}`, displayName: 'Cifrado' },
    channelSince: new Date().toISOString(),
  } as unknown as VoiceState;
  await valkey.hset(VOICE_KEYS.guild(guildId), userId, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(userId), guildId);
}

async function leaveVoice(guildId: string, userId: string) {
  await valkey.hdel(VOICE_KEYS.guild(guildId), userId);
  await valkey.del(VOICE_KEYS.user(userId));
}

interface Grants {
  readonly sub: string;
  readonly video: {
    readonly room: string;
    readonly roomJoin: boolean;
    readonly canSubscribe: boolean;
    readonly canPublish: boolean;
    readonly canPublishData: boolean;
    /** With no source at all, the JWT doesn't carry it. */
    readonly canPublishSources?: string[];
  };
}

/** What the LiveKit JWT grants (without checking the signature: LiveKit does that). */
function grants(token: unknown): Grants {
  const payload = String(token).split('.')[1] ?? '';
  return JSON.parse(Buffer.from(payload, 'base64url').toString()) as Grants;
}

describe('roomPermission', () => {
  const all = ['microphone', 'camera', 'screen_share', 'screen_share_audio'] as const;

  it('always allows sending data messages: that is how the encryption keys travel', () => {
    for (const state of [
      null,
      { mute: false, deaf: false, selfStream: false },
      { mute: true, deaf: false, selfStream: false },
      { mute: false, deaf: true, selfStream: false },
      { mute: true, deaf: true, selfStream: true },
    ]) {
      expect(roomPermission(all, state).canPublishData).toBe(true);
    }
  });

  it('muted by a moderator, no microphone; deafened, receives nothing', () => {
    const normal = roomPermission(all, { mute: false, deaf: false, selfStream: false });
    expect(normal).toMatchObject({ canSubscribe: true, canPublish: true });
    expect(normal.canPublishSources).toEqual([TrackSource.MICROPHONE, TrackSource.CAMERA]);

    const muted = roomPermission(all, { mute: true, deaf: false, selfStream: false });
    expect(muted.canPublishSources).toEqual([TrackSource.CAMERA]);
    expect(muted.canSubscribe).toBe(true);

    const deafened = roomPermission(all, { mute: false, deaf: true, selfStream: false });
    expect(deafened.canSubscribe).toBe(false);

    // With nothing to publish (muted and without a camera), no `canPublish` either: data
    // goes separately.
    const none = roomPermission(['microphone'], { mute: true, deaf: false, selfStream: false });
    expect(none).toMatchObject({ canPublish: false, canPublishData: true, canPublishSources: [] });
  });
});

describe('POST /channels/:id/voice with end-to-end encryption', () => {
  let ana: User;
  let asAna: ReturnType<typeof actingAs>;
  let server: string;
  let lounge: string;
  let inside = false;

  beforeAll(async () => {
    ana = await createUser();
    asAna = actingAs(ana);
    const created = await asAna('POST', '/api/v1/guilds', { name: 'Con cifrado' });
    server = String(created.body?.['id']);
    lounge = String(
      (
        await asAna('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'voice',
          name: 'Charla',
        })
      ).body?.['id'],
    );
  }, 30_000);

  afterAll(async () => {
    if (inside) await leaveVoice(server, ana.id);
  });

  it('an older client (without `e2ee: true`) gets CLIENT_OUTDATED, also when already inside', async () => {
    await joinVoice(server, lounge, ana.id);
    inside = true;
    for (const body of [undefined, {}, { e2ee: false }, { e2ee: 'true' }]) {
      const response = await asAna('POST', `/api/v1/channels/${lounge}/voice`, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body?.['code']).toBe(ErrorCode.CLIENT_OUTDATED);
    }
  });

  it('with `e2ee: true`, the token allows sending data and only for that room', async () => {
    await joinVoice(server, lounge, ana.id);
    const response = await asAna('POST', `/api/v1/channels/${lounge}/voice`, { e2ee: true });
    expect(response.status).toBe(200);
    const { sub, video } = grants(response.body?.['token']);
    expect(sub).toBe(ana.id);
    expect(video).toMatchObject({
      room: `voice:${server}:${lounge}`,
      roomJoin: true,
      canSubscribe: true,
      canPublishData: true,
    });
    // The screen isn't in the token (it's granted when pressing "Share your screen").
    expect(video.canPublishSources).toEqual(['microphone']);
  });

  it('muted by a moderator: the token has no microphone, but it does have data', async () => {
    await joinVoice(server, lounge, ana.id, { mute: true });
    const { video } = grants(
      (await asAna('POST', `/api/v1/channels/${lounge}/voice`, { e2ee: true })).body?.['token'],
    );
    expect(video.canPublishSources ?? []).toEqual([]);
    expect(video.canPublishData).toBe(true);
    expect(video.canSubscribe).toBe(true);
  });

  it('deafened by a moderator: receives nothing, but gives and asks for keys', async () => {
    await joinVoice(server, lounge, ana.id, { deaf: true });
    const { video } = grants(
      (await asAna('POST', `/api/v1/channels/${lounge}/voice`, { e2ee: true })).body?.['token'],
    );
    expect(video.canSubscribe).toBe(false);
    expect(video.canPublishData).toBe(true);
    expect(video.canPublishSources).toEqual(['microphone']);
  });
});

/**
 * A bot never answers a call (docs/05): in a DM with a bot the API gives no token and doesn't
 * ring, whatever the client asks. The DMs are written straight to Postgres, as the API leaves
 * them (`findOrCreateDirectMessage`), and deleted at the end with the bot. Ana and the bot share
 * a server, as after installing it: otherwise the DM is closed (`4009`) and refused before the
 * call is even looked at.
 */
describe('calls in a DM with a bot', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let server = '';
  const botId = generate();
  const botDm = { guildId: generate().toString(), channelId: generate().toString() };
  const peopleDm = { guildId: generate().toString(), channelId: generate().toString() };

  async function insertDm(dm: { guildId: string; channelId: string }, otherId: bigint) {
    const guildId = BigInt(dm.guildId);
    await db.insert(schema.guilds).values({ id: guildId, type: 'dm' });
    await db.insert(schema.guildMembers).values([
      { guildId, userId: BigInt(ana.id) },
      { guildId, userId: otherId },
    ]);
    await db
      .insert(schema.channels)
      .values({ id: BigInt(dm.channelId), guildId, type: 'text', name: 'dm' });
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = actingAs(ana);
    await db.insert(schema.users).values({
      id: botId,
      username: `bot${botId.toString(36)}`,
      displayName: 'Call bot',
      email: `${botId.toString()}@bots.invalid`,
      bot: true,
    });
    server = String((await asAna('POST', '/api/v1/guilds', { name: 'With a bot' })).body?.['id']);
    await db.insert(schema.guildMembers).values({ guildId: BigInt(server), userId: botId });
    await insertDm(botDm, botId);
    await insertDm(peopleDm, BigInt(luis.id));
  }, 30_000);

  afterAll(async () => {
    for (const dm of [botDm, peopleDm]) {
      await leaveVoice(dm.guildId, ana.id);
      await valkey.del(CALL_KEYS.call(dm.channelId), CALL_KEYS.participants(dm.channelId));
      await db.delete(schema.messages).where(eq(schema.messages.channelId, BigInt(dm.channelId)));
    }
    await db
      .delete(schema.guilds)
      .where(
        inArray(schema.guilds.id, [
          BigInt(botDm.guildId),
          BigInt(peopleDm.guildId),
          ...(server === '' ? [] : [BigInt(server)]),
        ]),
      );
    await db.delete(schema.users).where(eq(schema.users.id, botId));
  });

  it('joining its call gets no token and starts nothing, even with the voice state written', async () => {
    // As if the gateway had let the op 4 in (it doesn't either): the API still says no.
    await joinVoice(botDm.guildId, botDm.channelId, ana.id);
    const response = await asAna('POST', `/api/v1/channels/${botDm.channelId}/voice`, {
      e2ee: true,
    });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: ErrorCode.MISSING_PERMISSIONS });
    expect(typeof response.body?.['message']).toBe('string');
    expect(response.body?.['token']).toBeUndefined();

    // No call and no `call_started`: nothing rings.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await valkey.exists(CALL_KEYS.call(botDm.channelId))).toBe(0);
    const [message] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(eq(schema.messages.channelId, BigInt(botDm.channelId)))
      .limit(1);
    expect(message).toBeUndefined();
  });

  it('ringing in it is refused', async () => {
    const response = await asAna('POST', `/api/v1/channels/${botDm.channelId}/call/ring`, {});
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: ErrorCode.MISSING_PERMISSIONS });
  });

  it('a DM between two people still calls', async () => {
    await joinVoice(peopleDm.guildId, peopleDm.channelId, ana.id);
    const response = await asAna('POST', `/api/v1/channels/${peopleDm.channelId}/voice`, {
      e2ee: true,
    });
    expect(response.status).toBe(200);
    expect(grants(response.body?.['token']).video.room).toBe(
      `voice:${peopleDm.guildId}:${peopleDm.channelId}`,
    );
    // The call starts and rings Luis (after the token: it doesn't make it wait).
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await valkey.exists(CALL_KEYS.call(peopleDm.channelId))) === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const call = JSON.parse((await valkey.get(CALL_KEYS.call(peopleDm.channelId))) ?? '{}') as {
      ringing?: { userId: string }[];
    };
    expect(call.ringing?.map((entry) => entry.userId)).toEqual([luis.id]);
  });
});
