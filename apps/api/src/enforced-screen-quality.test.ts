import { createHash } from 'node:crypto';

import { and, eq, isNull, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, VOICE_KEYS, generate, type VoiceState } from '@klang/shared';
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

/**
 * Screen quality, enforced from the server (docs/05): the viewers' reports
 * (`POST /channels/:id/voice/stream-reports`), the warning, the revocation, the error when
 * sharing again and LiveKit's `track_published` webhook.
 *
 * Against the real API (the one in `.env`). Who is in voice is recorded in Valkey as the
 * gateway would (and `selfStream` as `POST /voice/stream` would leave it): there's nobody in
 * LiveKit here, so what is declared right now (`getParticipant`) is unknown and doesn't
 * count. The grace period after the warning is brought forward by rewriting when the warning
 * was given, instead of waiting for it. At the end, what these tests created is removed,
 * nothing else.
 *
 * The reports go without `fuente`, as a 0.0.17 client sends them: they are about the
 * screen. The camera part, in `enforced-camera-quality.test.ts`.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const LIVEKIT_API_KEY = process.env['LIVEKIT_API_KEY'] ?? '';
const LIVEKIT_API_SECRET = process.env['LIVEKIT_API_SECRET'] ?? '';

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface Response {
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
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `pi${suffix}`,
      displayName: name,
      email: `pi${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as { id: string };
  return { cookie, id: me.id };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<Response> => {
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
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

/** Puts someone in a voice channel, as the gateway does (and `selfStream`, as the API does). */
async function joinVoice(
  guildId: string,
  channelId: string,
  userId: string,
  { selfStream = false, deaf = false } = {},
) {
  const state = {
    guildId,
    channelId,
    userId,
    sessionId: `prueba-${userId}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream,
    mute: false,
    deaf,
    user: { id: userId, username: `u${userId}`, displayName: 'Pantalla' },
    channelSince: new Date().toISOString(),
  } as unknown as VoiceState;
  await valkey.hset(VOICE_KEYS.guild(guildId), userId, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(userId), guildId);
}

async function leaveVoice(guildId: string, userId: string) {
  await valkey.hdel(VOICE_KEYS.guild(guildId), userId);
  await valkey.del(VOICE_KEYS.user(userId));
}

async function stateOf(guildId: string, userId: string): Promise<VoiceState | null> {
  const raw = await valkey.hget(VOICE_KEYS.guild(guildId), userId);
  return raw === null ? null : (JSON.parse(raw) as VoiceState);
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

async function until<T>(read: () => Promise<T | null | undefined> | T | null | undefined) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** What a viewer measures from a stream like the cracked client's: 1080p at 60 fps and 8 Mbps. */
const CRACKED = { width: 1920, height: 1080, fps: 59.6, bitrate: 7_900_000, seconds: 20 };
/** What they measure from a normal free screen. */
const NORMAL = { width: 1280, height: 720, fps: 29.8, bitrate: 2_600_000, seconds: 20 };
const P720_30 = { width: 1280, height: 720, fps: 30 };
const P1080_60 = { width: 1920, height: 1080, fps: 60 };
const P1440_60 = { width: 2560, height: 1440, fps: 60 };
/** What they measure from a Pro screen at 1440p60 with its hardware cap (12 Mbps, 0.0.18). */
const PRO_1440 = { width: 2560, height: 1440, fps: 59.6, bitrate: 12_000_000, seconds: 20 };

describe('declaradoExcede: what the track declares in LiveKit', () => {
  const track = (
    width: number,
    height: number,
    layers: { width: number; height: number }[] = [],
  ) => ({
    source: TrackSource.SCREEN_SHARE,
    width,
    height,
    layers,
  });

  it('within the plan (or without a size), no; 1080p with a 720p plan, yes', () => {
    expect(declaredExceeds(track(1280, 720), P720_30)).toBe(false);
    expect(declaredExceeds(track(0, 0), P720_30)).toBe(false);
    expect(declaredExceeds(track(1920, 1080), P720_30)).toBe(true);
    expect(declaredExceeds(track(1920, 1080), { width: 1920, height: 1080, fps: 60 })).toBe(false);
    // 1440p (Pro and Tier 2 since 0.0.18): within theirs, and over 1080p.
    expect(declaredExceeds(track(2560, 1440, [{ width: 1280, height: 720 }]), P1440_60)).toBe(
      false,
    );
    expect(declaredExceeds(track(2560, 1440), P1080_60)).toBe(true);
  });

  it('also looks at the simulcast layers', () => {
    expect(declaredExceeds(track(1280, 720, [{ width: 640, height: 360 }]), P720_30)).toBe(false);
    expect(
      declaredExceeds(
        track(1280, 720, [
          { width: 640, height: 360 },
          { width: 1920, height: 1080 },
        ]),
        P720_30,
      ),
    ).toBe(true);
  });
});

describe('POST /channels/:id/voice/stream-reports and the revocation', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let zoe: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let byEva: ReturnType<typeof as>;
  let byZoe: ReturnType<typeof as>;
  let guild: string;
  let chat: string;

  const report = (who: ReturnType<typeof as>, measurement: object, userId = ana.id) =>
    who('POST', `/api/v1/channels/${chat}/voice/stream-reports`, {
      userId,
      measurement: measurement,
    });

  /** What these tests leave in Valkey, gone. */
  async function cleanUp() {
    for (const user of [ana, luis, eva, zoe]) {
      await leaveVoice(guild, user.id);
      await valkey.del(
        SCREEN_KEYS.warning(user.id),
        SCREEN_KEYS.revoked(user.id),
        SCREEN_KEYS.witnesses(guild, chat, user.id),
        CAMERA_KEYS.warning(user.id),
        CAMERA_KEYS.witnesses(guild, chat, user.id),
        `rl:viewer-report:${user.id}`,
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
    byAna = as(ana);
    byLuis = as(luis);
    byEva = as(eva);
    byZoe = as(zoe);
    const created = await byAna('POST', '/api/v1/guilds', { name: 'Pantallas' });
    guild = String(created.body?.['id']);
    const general = String((created.body?.['channels'] as { id: string }[])[0]?.id);
    chat = String(
      (
        await byAna('POST', `/api/v1/guilds/${guild}/channels`, {
          type: 'voice',
          name: 'Charla',
        })
      ).body?.['id'],
    );
    const invite = await byAna('POST', `/api/v1/channels/${general}/invites`, {});
    const code = String(invite.body?.['code']);
    for (const who of [byLuis, byEva]) {
      expect((await who('POST', `/api/v1/invites/${code}`)).status).toBeLessThan(300);
    }
  }, 60_000);

  beforeEach(async () => {
    await cleanUp();
  });

  /** An individual plan for someone, as staff would grant it (`plan_grants`). */
  async function grantPlan(user: User, plan: 'plus' | 'pro') {
    await db.insert(schema.planGrants).values({
      id: generate(),
      userId: BigInt(user.id),
      plan,
      reason: 'pantalla-impuesta.test',
      createdBy: BigInt(user.id),
    });
  }

  /** Removes the plans these tests have granted them. */
  async function revokePlans(user: User) {
    await db
      .update(schema.planGrants)
      .set({ endedAt: new Date() })
      .where(and(eq(schema.planGrants.userId, BigInt(user.id)), isNull(schema.planGrants.endedAt)));
  }

  afterAll(async () => {
    await cleanUp();
    await revokePlans(ana);
  });

  it('without being in that voice channel: 4005 NOT_IN_VOICE; without being in the server, not even that', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    const outside = await report(byLuis, CRACKED);
    expect(outside.status).toBe(409);
    expect(outside.body?.['code']).toBe(ErrorCode.NOT_IN_VOICE);

    // Zoe isn't in the server: she doesn't see the channel.
    const foreign = await report(byZoe, CRACKED);
    expect(foreign.status).toBeGreaterThanOrEqual(403);
    expect(foreign.status).toBeLessThan(500);
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
  });

  it("of someone who isn't sharing in that channel: 6071; of oneself and with impossible measurements: 400", async () => {
    await joinVoice(guild, chat, ana.id);
    await joinVoice(guild, chat, luis.id);
    const notSharing = await report(byLuis, CRACKED);
    expect(notSharing.status).toBe(409);
    expect(notSharing.body?.['code']).toBe(ErrorCode.SCREEN_SHARE_NOT_ACTIVE);

    await joinVoice(guild, chat, luis.id, { selfStream: true });
    const own = await report(byLuis, CRACKED, luis.id);
    expect(own.status).toBe(400);
    expect(own.body?.['code']).toBe(ErrorCode.INVALID_BODY);

    const impossible = await report(byLuis, { ...CRACKED, width: 100_000 });
    expect(impossible.status).toBe(400);
  });

  it('a 0.0.17 client (without `source`) and a new one with `source: screen` count the same', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    await joinVoice(guild, chat, eva.id);
    // Luis, with an old client; Eva, with the new one: both are witnesses of the screen.
    expect((await report(byLuis, CRACKED)).body).toMatchObject({ quality: P720_30 });
    const newer = await byEva('POST', `/api/v1/channels/${chat}/voice/stream-reports`, {
      userId: ana.id,
      source: 'screen',
      measurement: CRACKED,
    });
    expect(newer.status).toBe(200);
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
    expect(await valkey.exists(CAMERA_KEYS.warning(ana.id))).toBe(0);
  });

  it('of a camera in a server channel (there are no cameras): 6072', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    const camera = await byLuis('POST', `/api/v1/channels/${chat}/voice/stream-reports`, {
      userId: ana.id,
      source: 'camera',
      measurement: CRACKED,
    });
    expect(camera.status).toBe(409);
    expect(camera.body?.['code']).toBe(ErrorCode.CAMERA_NOT_ACTIVE);
    expect(await valkey.exists(CAMERA_KEYS.witnesses(guild, chat, ana.id))).toBe(0);
  });

  it('under the limit: it answers the allowed quality and nothing happens', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    const response = await report(byLuis, NORMAL);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ quality: P720_30 });
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
    expect(await valkey.exists(SCREEN_KEYS.witnesses(guild, chat, ana.id))).toBe(0);
  });

  it('with more people in the channel, one witness is not enough; the second confirms and the warning arrives', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    await joinVoice(guild, chat, eva.id);
    const listener = await listen(ana.id);
    try {
      // Luis alone (he could be lying): it's recorded, but nobody is warned.
      expect((await report(byLuis, CRACKED)).body).toMatchObject({ quality: P720_30 });
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
      // Repeating doesn't turn him into two witnesses.
      await report(byLuis, CRACKED);
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);

      // Eva sees it too: warning, only to Ana.
      expect((await report(byEva, CRACKED)).status).toBe(200);
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
      const [warning] = await until(() => {
        const warnings = listener.of(GatewayEvent.SCREEN_SHARE_QUALITY_WARNING);
        return warnings.length > 0 ? warnings : null;
      });
      expect(warning?.data).toEqual({
        guildId: guild,
        channelId: chat,
        allowed: P720_30,
        graceSeconds: GRACE_AFTER_WARNING_MS / 1000,
      });
      // She keeps sharing: warning revokes nothing.
      expect((await stateOf(guild, ana.id))?.selfStream).toBe(true);
    } finally {
      await listener.close();
    }
  });

  it("within the grace period it isn't revoked; after it, it is, it's announced and she can't share again", async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    await joinVoice(guild, chat, eva.id);
    const listener = await listen(ana.id);
    try {
      await report(byLuis, CRACKED);
      await report(byEva, CRACKED);
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);

      // Within the grace period: nothing else.
      await report(byLuis, CRACKED);
      expect((await stateOf(guild, ana.id))?.selfStream).toBe(true);
      expect(await valkey.exists(SCREEN_KEYS.revoked(ana.id))).toBe(0);

      // Past the grace period (the warning is brought forward instead of waiting) and she
      // carries on: out.
      await valkey.set(
        SCREEN_KEYS.warning(ana.id),
        String(Date.now() - GRACE_AFTER_WARNING_MS - 1_000),
        'KEEPTTL',
      );
      expect((await report(byEva, CRACKED)).status).toBe(200);
      expect((await stateOf(guild, ana.id))?.selfStream).toBe(false);
      const suspendedUntil = await valkey.get(SCREEN_KEYS.revoked(ana.id));
      expect(suspendedUntil).not.toBeNull();
      const [revocation] = await until(() => {
        const revocations = listener.of(GatewayEvent.SCREEN_SHARE_REVOKED);
        return revocations.length > 0 ? revocations : null;
      });
      expect(revocation?.data).toEqual({
        guildId: guild,
        channelId: chat,
        allowed: P720_30,
        until: suspendedUntil,
      });
      // No pending warning or witnesses: it starts from scratch.
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);

      // Sharing again: 6070 with until when (before looking at LiveKit).
      const again = await byAna('POST', `/api/v1/channels/${chat}/voice/stream`, {
        active: true,
      });
      expect(again.status).toBe(403);
      expect(again.body?.['code']).toBe(ErrorCode.SCREEN_SHARE_SUSPENDED);
      expect(again.body?.['details']).toMatchObject({ until: suspendedUntil });

      // She no longer shares: a late report is rejected and doesn't revoke again.
      const late = await report(byLuis, CRACKED);
      expect(late.body?.['code']).toBe(ErrorCode.SCREEN_SHARE_NOT_ACTIVE);
    } finally {
      await listener.close();
    }
  });

  it('alone with whoever shares, one witness is enough, but only if it is clear (not just bitrate)', async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    // 720p30 at 9 Mbps: over the bitrate, but that alone isn't clear.
    await report(byLuis, { ...NORMAL, bitrate: 9_000_000 });
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
    // 1080p: clear.
    await report(byLuis, CRACKED);
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
  });

  it("deafened by a moderator receives nothing: what they say doesn't count", async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id, { deaf: true });
    expect((await report(byLuis, CRACKED)).body).toMatchObject({ quality: P720_30 });
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
    expect(await valkey.exists(SCREEN_KEYS.witnesses(guild, chat, ana.id))).toBe(0);
  });

  it('a legitimate screen in a Tier 2 (1440p60 at 12 Mbps since 0.0.18): no warning', async () => {
    await db
      .update(schema.guilds)
      .set({ tier: 2 })
      .where(eq(schema.guilds.id, BigInt(guild)));
    try {
      await joinVoice(guild, chat, ana.id, { selfStream: true });
      await joinVoice(guild, chat, luis.id);
      await joinVoice(guild, chat, eva.id);
      for (const who of [byLuis, byEva]) {
        expect((await report(who, PRO_1440)).body).toMatchObject({ quality: P1440_60 });
      }
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
      expect(await valkey.exists(SCREEN_KEYS.witnesses(guild, chat, ana.id))).toBe(0);
    } finally {
      await db
        .update(schema.guilds)
        .set({ tier: 0 })
        .where(eq(schema.guilds.id, BigInt(guild)));
    }
  });

  it('with Pro, in a server without a tier, 1440p60 at 12 Mbps is hers: no warning', async () => {
    await grantPlan(ana, 'pro');
    try {
      await joinVoice(guild, chat, ana.id, { selfStream: true });
      await joinVoice(guild, chat, luis.id);
      // Alone: a single witness is enough if it's clear; this one has nothing to warn about.
      expect((await report(byLuis, PRO_1440)).body).toMatchObject({ quality: P1440_60 });
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
      expect(await valkey.exists(SCREEN_KEYS.witnesses(guild, chat, ana.id))).toBe(0);
    } finally {
      await revokePlans(ana);
    }
  });

  it('with Plus, 1080p60 is hers (0.0.18): no warning; 1440p60, warning', async () => {
    await grantPlan(ana, 'plus');
    try {
      await joinVoice(guild, chat, ana.id, { selfStream: true });
      await joinVoice(guild, chat, luis.id);
      expect((await report(byLuis, CRACKED)).body).toMatchObject({ quality: P1080_60 });
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
      // 1440p with a 1080p plan: clear (the resolution), and one witness alone is enough.
      expect((await report(byLuis, PRO_1440)).body).toMatchObject({ quality: P1080_60 });
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
    } finally {
      await revokePlans(ana);
    }
  });

  it("without plan or tier, a screen at 1080p60 (Plus's) gets a warning", async () => {
    await joinVoice(guild, chat, ana.id, { selfStream: true });
    await joinVoice(guild, chat, luis.id);
    expect((await report(byLuis, CRACKED)).body).toMatchObject({ quality: P720_30 });
    expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
  });

  describe('LiveKit webhook: track_published', () => {
    /** An event signed the way LiveKit signs it: a JWT with the body's SHA-256. */
    async function webhook(event: object, { secret = LIVEKIT_API_SECRET } = {}) {
      const body = JSON.stringify(event);
      const token = new AccessToken(LIVEKIT_API_KEY, secret);
      token.sha256 = createHash('sha256').update(body).digest('base64');
      return fetch(`${API}/webhooks/livekit`, {
        method: 'POST',
        headers: { 'content-type': 'application/webhook+json', authorization: await token.toJwt() },
        body,
      });
    }

    const published = (width: number, height: number, source = 'SCREEN_SHARE') => ({
      id: `EV_${Math.random().toString(36).slice(2)}`,
      event: 'track_published',
      createdAt: String(Math.floor(Date.now() / 1000)),
      room: { name: `voice:${guild}:${chat}` },
      participant: { identity: ana.id },
      track: {
        sid: 'TR_prueba',
        type: 'VIDEO',
        source,
        width,
        height,
        simulcast: true,
        layers: [{ quality: 'LOW', width: Math.round(width / 3), height: Math.round(height / 3) }],
      },
    });

    it('a screen declaring 1080p with a 720p plan: warning', async () => {
      await joinVoice(guild, chat, ana.id, { selfStream: true });
      const listener = await listen(ana.id);
      try {
        expect((await webhook(published(1920, 1080))).status).toBe(204);
        expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(1);
        await until(() => {
          const warnings = listener.of(GatewayEvent.SCREEN_SHARE_QUALITY_WARNING);
          return warnings.length > 0 ? warnings : null;
        });
      } finally {
        await listener.close();
      }
    });

    it("within the plan, or a camera, doesn't warn about the screen; and without LiveKit's signature, 401", async () => {
      await joinVoice(guild, chat, ana.id, { selfStream: true });
      expect((await webhook(published(1280, 720))).status).toBe(204);
      expect((await webhook(published(1920, 1080, 'CAMERA'))).status).toBe(204);
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);

      const forged = await webhook(published(1920, 1080), {
        secret: 'otro-secreto-que-no-es-el-bueno',
      });
      expect(forged.status).toBe(401);
      expect(await valkey.exists(SCREEN_KEYS.warning(ana.id))).toBe(0);
    });
  });
});
