import { createHash } from 'node:crypto';

import { and, eq, isNull, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  CALL_KEYS,
  ErrorCode,
  VOICE_KEYS,
  cameraBitrate,
  generate,
  getEntitlements,
  type VoiceState,
} from '@klang/shared';
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import {
  CAMERA_KEYS,
  SCREEN_KEYS,
  GRACE_AFTER_WARNING_MS,
  declaredExceeds,
} from './enforced-quality.js';
import { valkey } from './valkey.js';
import { roomPermission } from './voice.js';

/**
 * Camera quality, enforced from the server (docs/05): the reports from those who watch it
 * (`POST /channels/:id/voice/stream-reports` with `source: 'camera'`), the warning, the
 * revocation, the token that doesn't grant it while it lasts and the `track_published` webhook.
 *
 * Against the real API (the one in the `.env`), in a DM and in a group, which is where there's
 * a camera. Who is in the call is written to Valkey as the gateway would: here nobody is in
 * LiveKit, so what each one has published isn't known (and doesn't count, neither for nor
 * against). The grace period after the warning is fast-forwarded by rewriting when the warning
 * was given. At the end, whatever these tests created is removed, nothing else.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const LIVEKIT_API_KEY = process.env['LIVEKIT_API_KEY'] ?? '';
const LIVEKIT_API_SECRET = process.env['LIVEKIT_API_SECRET'] ?? '';

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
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
  const username = `ci${suffix}`;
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
  const me = (await registration.json()) as { id: string };
  return { cookie, id: me.id, username };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    for (let attempt = 0; ; attempt++) {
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
      // The docs/01 limits on creating conversations are not what's being tested here.
      if (response.status === 429 && attempt < 15 && !path.includes('stream-reports')) {
        await new Promise((done) => setTimeout(done, 1_000));
        continue;
      }
      return {
        status: response.status,
        body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      };
    }
  };
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await actingAs(a)('POST', '/api/v1/users/@me/relationships', { username: b.username });
  const accepted = await actingAs(b)('PUT', `/api/v1/users/@me/relationships/${a.id}`, {
    type: 'friend',
  });
  expect(accepted.status).toBeLessThan(300);
}

/** Puts someone in a conversation's call, like the gateway. */
async function joinVoice(guildId: string, channelId: string, userId: string) {
  const state = {
    guildId,
    channelId,
    userId,
    sessionId: `prueba-${userId}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    mute: false,
    deaf: false,
    user: { id: userId, username: `u${userId}`, displayName: 'Cámara' },
    channelSince: new Date().toISOString(),
  } as unknown as VoiceState;
  await valkey.hset(VOICE_KEYS.guild(guildId), userId, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(userId), guildId);
}

async function leaveVoice(guildId: string, userId: string) {
  await valkey.hdel(VOICE_KEYS.guild(guildId), userId);
  await valkey.del(VOICE_KEYS.user(userId));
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
    of: (event: string) => received.filter((r) => r.event === event),
    close: () => listener.quit(),
  };
}

async function waitFor<T>(read: () => T | null | undefined) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** What the LiveKit JWT grants (without checking the signature: LiveKit does that). */
function tokenSources(token: unknown): string[] {
  const body = String(token).split('.')[1] ?? '';
  const { video } = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
    video: { canPublishSources?: string[] };
  };
  return video.canPublishSources ?? [];
}

const P720_30 = { width: 1280, height: 720, fps: 30 };
/** A camera forced to 1080p60 (more resolution and fps than the plan): a clear excess. */
const FORCED = { width: 1920, height: 1080, fps: 59.4, bitrate: 6_000_000, seconds: 20 };
/** What Klangcord does with the camera: the usual resolution, at 8 Mbps. Bitrate only. */
const BITRATE_ONLY = { width: 1280, height: 720, fps: 29.9, bitrate: 6_500_000, seconds: 20 };
/** A normal camera on the free plan: 720p30 at 1.7 Mbps. */
const NORMAL = { width: 1280, height: 720, fps: 29.8, bitrate: 1_650_000, seconds: 20 };

describe('permisoEnLaSala with the camera revoked', () => {
  it('removes the camera and nothing else; without a revocation, it leaves it', () => {
    const sources = ['microphone', 'camera'] as const;
    const state = { mute: false, deaf: false, selfStream: false };
    expect(roomPermission(sources, state).canPublishSources).toEqual([
      TrackSource.MICROPHONE,
      TrackSource.CAMERA,
    ]);
    const without = roomPermission(sources, state, { cameraRevoked: true });
    expect(without.canPublishSources).toEqual([TrackSource.MICROPHONE]);
    expect(without.canPublish).toBe(true);
    expect(without.canPublishData).toBe(true);
    // With the screen granted, the screen stays.
    expect(
      roomPermission(
        ['microphone', 'camera', 'screen_share', 'screen_share_audio'],
        { ...state, selfStream: true },
        { cameraRevoked: true },
      ).canPublishSources,
    ).toEqual([TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]);
  });
});

describe('declaradoExcede with a camera', () => {
  const camera = (width: number, height: number) => ({
    source: TrackSource.CAMERA,
    width,
    height,
    layers: [{ width: Math.round(width / 4), height: Math.round(height / 4) }],
  });

  it('720p and a 4:3 webcam fit in 720p; 1080p doesn’t', () => {
    expect(declaredExceeds(camera(1280, 720), P720_30)).toBe(false);
    expect(declaredExceeds(camera(1280, 960), P720_30)).toBe(false);
    expect(declaredExceeds(camera(1920, 1080), P720_30)).toBe(true);
    // A 1280 × 960 screen would go over: the 4:3 rule is only for the camera.
    expect(
      declaredExceeds({ ...camera(1280, 960), source: TrackSource.SCREEN_SHARE }, P720_30),
    ).toBe(true);
  });
});

describe('the camera in a DM and in a group: reports, warning, revocation and token', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let zoe: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asEva: ReturnType<typeof actingAs>;
  let asZoe: ReturnType<typeof actingAs>;
  /** Ana and Luis's DM. */
  let dm: { guildId: string; channelId: string };
  /** Ana, Luis and Eva's group. */
  let group: { guildId: string; channelId: string };

  const report = (
    who: ReturnType<typeof actingAs>,
    where: { channelId: string },
    measurement: object,
    { userId = ana.id, source = 'camera' }: { userId?: string; source?: string } = {},
  ) =>
    who('POST', `/api/v1/channels/${where.channelId}/voice/stream-reports`, {
      userId,
      source,
      measurement,
    });

  const warned = async () => valkey.exists(CAMERA_KEYS.warning(ana.id));

  /** What these tests leave in Valkey, gone (also the call the token starts). */
  async function cleanUp() {
    for (const place of [dm, group]) {
      await valkey.del(CALL_KEYS.call(place.channelId), CALL_KEYS.participants(place.channelId));
    }
    for (const user of [ana, luis, eva, zoe]) {
      for (const place of [dm, group]) {
        await leaveVoice(place.guildId, user.id);
        await valkey.del(
          CAMERA_KEYS.witnesses(place.guildId, place.channelId, user.id),
          SCREEN_KEYS.witnesses(place.guildId, place.channelId, user.id),
        );
      }
      await valkey.del(
        CAMERA_KEYS.warning(user.id),
        CAMERA_KEYS.revoked(user.id),
        SCREEN_KEYS.warning(user.id),
        SCREEN_KEYS.revoked(user.id),
        `rl:viewer-report:${user.id}`,
        `rl:voice:${user.id}`,
      );
    }
  }

  beforeAll(async () => {
    [ana, luis, eva, zoe] = await Promise.all([
      createUser('Ana'),
      createUser('Luis'),
      createUser('Eva'),
      createUser('Zoe'),
    ]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asEva = actingAs(eva);
    asZoe = actingAs(zoe);
    await becomeFriends(ana, luis);
    await becomeFriends(ana, eva);
    const opened = await asAna('POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] });
    expect(opened.status).toBe(200);
    dm = {
      guildId: String(opened.body?.['guildId']),
      channelId: String(opened.body?.['channelId']),
    };
    const created = await asAna('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, eva.id],
      name: 'Cámaras',
    });
    expect(created.status).toBe(200);
    group = {
      guildId: String(created.body?.['guildId']),
      channelId: String(created.body?.['channelId']),
    };
  }, 60_000);

  beforeEach(async () => {
    await cleanUp();
  });

  afterAll(async () => {
    await cleanUp();
    await db
      .update(schema.planGrants)
      .set({ endedAt: new Date() })
      .where(and(eq(schema.planGrants.userId, BigInt(ana.id)), isNull(schema.planGrants.endedAt)));
  });

  it('not being in the call: 4005; about someone not in it: 6072; about yourself: 400', async () => {
    await joinVoice(dm.guildId, dm.channelId, ana.id);
    const outside = await report(asLuis, dm, FORCED);
    expect(outside.status).toBe(409);
    expect(outside.body?.['code']).toBe(ErrorCode.NOT_IN_VOICE);

    await leaveVoice(dm.guildId, ana.id);
    await joinVoice(dm.guildId, dm.channelId, luis.id);
    const absent = await report(asLuis, dm, FORCED);
    expect(absent.status).toBe(409);
    expect(absent.body?.['code']).toBe(ErrorCode.CAMERA_NOT_ACTIVE);

    const own = await report(asLuis, dm, FORCED, { userId: luis.id });
    expect(own.status).toBe(400);

    // Zoe isn't in the DM: she can't see it.
    const foreign = await report(asZoe, dm, FORCED);
    expect(foreign.status).toBeGreaterThanOrEqual(403);
    expect(foreign.status).toBeLessThan(500);
    expect(await warned()).toBe(0);
  });

  it('below the limit: replies with their camera quality and nothing happens', async () => {
    await joinVoice(dm.guildId, dm.channelId, ana.id);
    await joinVoice(dm.guildId, dm.channelId, luis.id);
    const response = await report(asLuis, dm, NORMAL);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ quality: P720_30 });
    expect(await warned()).toBe(0);
    expect(await valkey.exists(CAMERA_KEYS.witnesses(dm.guildId, dm.channelId, ana.id))).toBe(0);
  });

  it('in a DM, the other one is the only witness: enough if it’s clear, not if it’s only bitrate', async () => {
    await joinVoice(dm.guildId, dm.channelId, ana.id);
    await joinVoice(dm.guildId, dm.channelId, luis.id);
    await report(asLuis, dm, BITRATE_ONLY);
    expect(await warned()).toBe(0);
    await report(asLuis, dm, FORCED);
    expect(await warned()).toBe(1);
    // It's the camera, not the screen.
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
  });

  it('warning; within the grace period nothing; after it, it’s revoked and the token doesn’t grant it for 10 min', async () => {
    await joinVoice(dm.guildId, dm.channelId, ana.id);
    await joinVoice(dm.guildId, dm.channelId, luis.id);
    const listener = await listen(ana.id);
    try {
      // Before: Ana's token carries the camera (it's a DM).
      const before = await asAna('POST', `/api/v1/channels/${dm.channelId}/voice`, { e2ee: true });
      expect(before.status).toBe(200);
      expect(tokenSources(before.body?.['token'])).toContain('camera');
      expect(before.body?.['cameraSuspendedUntil']).toBeUndefined();

      expect((await report(asLuis, dm, FORCED)).status).toBe(200);
      const [warning] = await waitFor(() => {
        const warnings = listener.of(GatewayEvent.CAMERA_QUALITY_WARNING);
        return warnings.length > 0 ? warnings : null;
      });
      expect(warning?.data).toEqual({
        guildId: dm.guildId,
        channelId: dm.channelId,
        allowed: P720_30,
        graceSeconds: GRACE_AFTER_WARNING_MS / 1000,
      });
      expect(listener.of(GatewayEvent.SCREEN_SHARE_QUALITY_WARNING)).toHaveLength(0);

      // Within the grace period: nothing else.
      await report(asLuis, dm, FORCED);
      expect(await valkey.exists(CAMERA_KEYS.revoked(ana.id))).toBe(0);

      // Past the grace period (the warning is moved back instead of waiting) and it goes on: out.
      await valkey.set(
        CAMERA_KEYS.warning(ana.id),
        String(Date.now() - GRACE_AFTER_WARNING_MS - 1_000),
        'KEEPTTL',
      );
      expect((await report(asLuis, dm, FORCED)).status).toBe(200);
      const until = await valkey.get(CAMERA_KEYS.revoked(ana.id));
      expect(until).not.toBeNull();
      const ttl = await valkey.pttl(CAMERA_KEYS.revoked(ana.id));
      expect(ttl).toBeGreaterThan(9 * 60_000);
      expect(ttl).toBeLessThanOrEqual(10 * 60_000);
      const [revocation] = await waitFor(() => {
        const revocations = listener.of(GatewayEvent.CAMERA_REVOKED);
        return revocations.length > 0 ? revocations : null;
      });
      expect(revocation?.data).toEqual({
        guildId: dm.guildId,
        channelId: dm.channelId,
        allowed: P720_30,
        until,
      });
      // No pending warning or witnesses; the screen, untouched.
      expect(await warned()).toBe(0);
      expect(await valkey.exists(SCREEN_KEYS.revoked(ana.id))).toBe(0);

      // The token she asks for while it lasts doesn't carry the camera, and says until when.
      const during = await asAna('POST', `/api/v1/channels/${dm.channelId}/voice`, { e2ee: true });
      expect(during.status).toBe(200);
      expect(tokenSources(during.body?.['token'])).toEqual(['microphone']);
      expect(during.body?.['cameraSuspendedUntil']).toBe(until);

      // It doesn't affect Luis: his still carries the camera.
      const luisToken = await asLuis('POST', `/api/v1/channels/${dm.channelId}/voice`, {
        e2ee: true,
      });
      expect(tokenSources(luisToken.body?.['token'])).toContain('camera');

      // Once the penalty is over, she has it again.
      await valkey.del(CAMERA_KEYS.revoked(ana.id));
      const after = await asAna('POST', `/api/v1/channels/${dm.channelId}/voice`, { e2ee: true });
      expect(tokenSources(after.body?.['token'])).toContain('camera');
      expect(after.body?.['cameraSuspendedUntil']).toBeUndefined();
    } finally {
      await listener.close();
    }
  });

  it('in a group with more people, one witness isn’t enough (not even clear); the second confirms', async () => {
    for (const user of [ana, luis, eva]) {
      await joinVoice(group.guildId, group.channelId, user.id);
    }
    expect((await report(asLuis, group, FORCED)).body).toMatchObject({ quality: P720_30 });
    expect(await warned()).toBe(0);
    // Repeating doesn't turn him into two witnesses.
    await report(asLuis, group, FORCED);
    expect(await warned()).toBe(0);
    // Eva sees it too (even if it's only the bitrate): warning.
    await report(asEva, group, BITRATE_ONLY);
    expect(await warned()).toBe(1);
  });

  it('with a paid plan, the camera at its plan’s quality gets no warning', async () => {
    await db.insert(schema.planGrants).values({
      id: generate(),
      userId: BigInt(ana.id),
      plan: 'plus',
      reason: 'camara-impuesta.test',
      createdBy: BigInt(ana.id),
    });
    // The one the plan gives, according to `getEntitlements` (Plus, 720p30 in a DM or a group;
    // Pro, 1080p30: docs/05). If Plus ever raises the camera, this still holds.
    const theirs = getEntitlements(null, 'plus').maxCameraQuality;
    const measured = {
      width: theirs.width,
      height: theirs.height,
      fps: theirs.fps - 0.3,
      bitrate: cameraBitrate(theirs),
      seconds: 20,
    };
    for (const user of [ana, luis, eva]) {
      await joinVoice(group.guildId, group.channelId, user.id);
    }
    for (const who of [asLuis, asEva]) {
      expect((await report(who, group, measured)).body).toMatchObject({ quality: theirs });
    }
    expect(await warned()).toBe(0);
  });

  describe('LiveKit webhook: track_published of a camera', () => {
    /** An event signed the way LiveKit signs it: a JWT with the SHA-256 of the body. */
    async function webhook(event: object) {
      const body = JSON.stringify(event);
      const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
      token.sha256 = createHash('sha256').update(body).digest('base64');
      return fetch(`${API}/webhooks/livekit`, {
        method: 'POST',
        headers: { 'content-type': 'application/webhook+json', authorization: await token.toJwt() },
        body,
      });
    }

    const published = (width: number, height: number) => ({
      id: `EV_${Math.random().toString(36).slice(2)}`,
      event: 'track_published',
      createdAt: String(Math.floor(Date.now() / 1000)),
      room: { name: `voice:${dm.guildId}:${dm.channelId}` },
      participant: { identity: ana.id },
      track: {
        sid: 'TR_camara',
        type: 'VIDEO',
        source: 'CAMERA',
        width,
        height,
        simulcast: true,
        layers: [{ quality: 'LOW', width: Math.round(width / 4), height: Math.round(height / 4) }],
      },
    });

    it('a camera declaring 1080p in a DM: camera warning', async () => {
      await joinVoice(dm.guildId, dm.channelId, ana.id);
      const listener = await listen(ana.id);
      try {
        expect((await webhook(published(1920, 1080))).status).toBe(204);
        expect(await warned()).toBe(1);
        await waitFor(() => {
          const warnings = listener.of(GatewayEvent.CAMERA_QUALITY_WARNING);
          return warnings.length > 0 ? warnings : null;
        });
      } finally {
        await listener.close();
      }
    });

    it('at 720p, or a 4:3 webcam of 1280 × 960, no', async () => {
      await joinVoice(dm.guildId, dm.channelId, ana.id);
      expect((await webhook(published(1280, 720))).status).toBe(204);
      expect((await webhook(published(1280, 960))).status).toBe(204);
      expect(await warned()).toBe(0);
    });
  });
});
