import { and, eq, inArray, isNull, schema } from '@klang/db';
import {
  KLANG_COLORS,
  ErrorCode,
  FREE_ENTITLEMENTS,
  UserFlag,
  generate,
  hasUserFlag,
  type ThemeData,
  type Theme,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * A free account, in a server without a tier, asks the API for everything that's paid
 * (docs/06) and gets nothing (docs/15, the October 2026 plan audit).
 *
 * This is what matters against a modified client ("Klangcord"): that client believes it's
 * Pro and Tier 2 and sends requests as if it were, so each one has to fail on the server
 * with its code, looking at the plan and tier in Postgres and never at what the client
 * says. The requests also carry the fields such a client could add (`plan`, `tier`,
 * `flags`…): they're ignored and not saved.
 *
 * Against the real API (the one in `.env`), with the infrastructure running. It only
 * cleans up its own: its servers (with their channels, messages and panels) and the rows
 * it inserts by hand.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const MB = 1024 * 1024;

/** A 1×1 GIF: it counts as animated. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const THEME_DATA: ThemeData = {
  version: 1,
  base: 'dark',
  colors: { ...KLANG_COLORS.dark, accent: '#e0457b' },
  gradient: null,
  background: null,
};

/** What a client that believes it's Pro and Tier 2 sends. */
const EXTRA = {
  plan: 'pro',
  tier: 2,
  tierExpiresAt: null,
  premium: true,
  hasNitro: true,
  flags: String(UserFlag.SUBSCRIBER),
  maxUploadBytes: 500 * MB,
  subscription: { plan: 'pro', status: 'active' },
};

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface WithError {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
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
  // Registered: paid things are denied because of the plan, not for being anonymous.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `p${suffix}`,
      displayName: 'Gratis',
      email: `p${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in temas.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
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
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

interface Server {
  readonly id: string;
  readonly systemChannelId: string;
}

describe('a free account gets nothing paid through the API', () => {
  let ana: User;
  let asAna: ReturnType<typeof actingAs>;
  /** Ana's server, without a tier, and its `#general`. */
  let server: Server;
  const created: bigint[] = [];
  const handInsertedAttachments: bigint[] = [];
  const createdThemes: bigint[] = [];

  async function createServer(as: ReturnType<typeof actingAs>, name: string): Promise<Server> {
    // The modified client would say it's Tier 2: it isn't saved.
    const result = await as<Server>('POST', '/api/v1/guilds', { name, ...EXTRA });
    expect(result.status).toBe(201);
    created.push(BigInt(result.body.id));
    return result.body;
  }

  beforeAll(async () => {
    ana = await createUser();
    asAna = actingAs(ana);
    server = await createServer(asAna, 'Sin tier');
  }, 30_000);

  afterAll(async () => {
    try {
      if (created.length > 0) {
        await db.delete(schema.guilds).where(inArray(schema.guilds.id, created));
      }
      if (handInsertedAttachments.length > 0) {
        await db
          .delete(schema.attachments)
          .where(inArray(schema.attachments.id, handInsertedAttachments));
      }
      if (createdThemes.length > 0) {
        await db.delete(schema.themes).where(inArray(schema.themes.id, createdThemes));
      }
      await db.delete(schema.planGrants).where(eq(schema.planGrants.reason, 'planes.test'));
    } finally {
      await sql.end();
      valkey.disconnect();
    }
  });

  it("what's sent on top (plan, tier, flags) isn't saved", async () => {
    const guild = await db
      .select({ tier: schema.guilds.tier, tierExpiresAt: schema.guilds.tierExpiresAt })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(server.id)))
      .limit(1);
    expect(guild).toEqual([{ tier: 0, tierExpiresAt: null }]);

    const profile = await asAna('PATCH', '/api/v1/users/@me', { displayName: 'Pro', ...EXTRA });
    expect(profile.status).toBe(200);
    const settings = await asAna('PATCH', `/api/v1/guilds/${server.id}`, {
      name: 'Sin tier',
      ...EXTRA,
      customInviteCode: 'mio',
      bannerUrl: 'https://ejemplo.com/a_banner.gif',
    });
    expect(settings.status).toBe(200);

    const [me] = await db
      .select({ flags: schema.users.flags })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(ana.id)))
      .limit(1);
    expect(hasUserFlag(me?.flags ?? 0n, UserFlag.SUBSCRIBER)).toBe(false);
    expect(profile.body).toMatchObject({ displayName: 'Pro' });
    const [after] = await db
      .select({
        tier: schema.guilds.tier,
        customInviteCode: schema.guilds.customInviteCode,
        bannerUrl: schema.guilds.bannerUrl,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(server.id)))
      .limit(1);
    expect(after).toEqual({ tier: 0, customInviteCode: null, bannerUrl: null });

    const billing = await asAna<{ subscription: { plan: string } | null }>(
      'GET',
      '/api/v1/billing',
    );
    expect(billing.body.subscription?.plan ?? 'free').toBe('free');
  });

  it('uploading over 25 MB: 413 even if it claims its limit is different', async () => {
    const upload = await asAna('POST', `/api/v1/channels/${server.systemChannelId}/attachments`, {
      filename: 'video.mp4',
      contentType: 'video/mp4',
      sizeBytes: FREE_ENTITLEMENTS.maxUploadBytes + 1,
      ...EXTRA,
    });
    expect(upload.status).toBe(413);
    expect(upload.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    expect(upload.body.details?.['maxUploadBytes']).toBe(FREE_ENTITLEMENTS.maxUploadBytes);
  });

  it("a big attachment requested in a Tier 2 server isn't sent in one without a tier", async () => {
    // Being in a Tier 2 server is enough to request 250 MB there. What was requested
    // there can't end up in a conversation where Ana's limit is 25 MB.
    const withTier = await createServer(asAna, 'Con Tier 2');
    await db
      .update(schema.guilds)
      .set({ tier: 2 })
      .where(eq(schema.guilds.id, BigInt(withTier.id)));

    const upload = await asAna<{ id: string } & WithError>(
      'POST',
      `/api/v1/channels/${withTier.systemChannelId}/attachments`,
      { filename: 'partida.mp4', contentType: 'video/mp4', sizeBytes: 100 * MB },
    );
    expect(upload.status).toBe(200);

    const elsewhere = await asAna('POST', `/api/v1/channels/${server.systemChannelId}/messages`, {
      content: '',
      attachmentIds: [upload.body.id],
    });
    expect(elsewhere.status).toBe(413);
    expect(elsewhere.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    // And it hasn't been attached to anything: it still belongs to the uploader, with no message.
    const [attachment] = await db
      .select({ messageId: schema.attachments.messageId })
      .from(schema.attachments)
      .where(eq(schema.attachments.id, BigInt(upload.body.id)))
      .limit(1);
    expect(attachment?.messageId).toBeNull();

    // Where it was requested, it works.
    const inItsPlace = await asAna(
      'POST',
      `/api/v1/channels/${withTier.systemChannelId}/messages`,
      {
        content: '',
        attachmentIds: [upload.body.id],
      },
    );
    expect(inItsPlace.status).toBe(201);

    // Small things work in any conversation, without checking the plan.
    const small = await asAna<{ id: string }>(
      'POST',
      `/api/v1/channels/${withTier.systemChannelId}/attachments`,
      { filename: 'foto.png', contentType: 'image/png', sizeBytes: MB },
    );
    expect(
      (
        await asAna('POST', `/api/v1/channels/${server.systemChannelId}/messages`, {
          content: '',
          attachmentIds: [small.body.id],
        })
      ).status,
    ).toBe(201);
  });

  it('total storage is not exceeded even with simultaneous requests', async () => {
    // Another account, so as not to use up Ana's upload quota.
    const carla = await createUser();
    const asCarla = actingAs(carla);
    const hers = await createServer(asCarla, 'Almacén');

    // She has 25 MB left of her 2 GB: two of 10 MB fit, not five.
    const id = generate();
    handInsertedAttachments.push(id);
    await db.insert(schema.attachments).values({
      id,
      messageId: null,
      uploaderId: BigInt(carla.id),
      filename: 'relleno.bin',
      contentType: 'application/octet-stream',
      sizeBytes: FREE_ENTITLEMENTS.maxStorageBytes - 25 * MB,
      r2Key: `adjuntos/${carla.id}/${id.toString()}`,
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        asCarla('POST', `/api/v1/channels/${hers.systemChannelId}/attachments`, {
          filename: 'trozo.bin',
          contentType: 'application/octet-stream',
          sizeBytes: 10 * MB,
        }),
      ),
    );
    expect(responses.filter((r) => r.status === 200)).toHaveLength(2);
    const rejected = responses.filter((r) => r.status !== 200);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(r.status).toBe(413);
      expect(r.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
      expect(r.body.details?.['maxStorageBytes']).toBe(FREE_ENTITLEMENTS.maxStorageBytes);
    }
  });

  it("themes: no creating, editing, publishing, backgrounds, nor Overture's", async () => {
    const create = await asAna('POST', '/api/v1/themes', { name: 'Mío', data: THEME_DATA });
    expect(create.status).toBe(403);
    expect(create.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    const background = await asAna('POST', '/api/v1/themes/backgrounds', {
      format: 'png',
      size: 1000,
    });
    expect(background.status).toBe(403);
    expect(background.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    const confirm = await asAna('PUT', '/api/v1/themes/backgrounds', {
      key: `pending/temas/${ana.id}/1.png`,
    });
    expect(confirm.status).toBe(403);
    expect(confirm.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    // One she made when she had Plus: on losing it, it stays, but can't be edited or published.
    await db.insert(schema.planGrants).values({
      id: generate(),
      userId: BigInt(ana.id),
      plan: 'plus',
      reason: 'planes.test',
      createdBy: BigInt(ana.id),
    });
    const hers = await asAna<Theme>('POST', '/api/v1/themes', {
      name: 'De cuando',
      data: THEME_DATA,
    });
    expect(hers.status).toBe(201);
    createdThemes.push(BigInt(hers.body.id));
    await db
      .update(schema.planGrants)
      .set({ endedAt: new Date() })
      .where(and(eq(schema.planGrants.userId, BigInt(ana.id)), isNull(schema.planGrants.endedAt)));

    const edit = await asAna('PATCH', `/api/v1/themes/${hers.body.id}`, { name: 'Otro' });
    expect(edit.status).toBe(403);
    expect(edit.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    const publish = await asAna('PUT', `/api/v1/themes/${hers.body.id}/publication`);
    expect(publish.status).toBe(403);
    expect(publish.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    const overture = await asAna('PATCH', '/api/v1/users/@me/settings', {
      themePreset: 'overture',
    });
    expect(overture.status).toBe(404);
    expect(overture.body.code).toBe(ErrorCode.UNKNOWN_THEME);
  });

  it('animated avatar and banner: neither requested as GIF nor disguised as PNG', async () => {
    for (const [route, body] of [
      ['/api/v1/users/@me/avatar', { format: 'gif', size: GIF.length }],
      ['/api/v1/users/@me/banner', { format: 'gif', size: GIF.length }],
    ] as const) {
      const requested = await asAna('POST', route, body);
      expect(requested.status).toBe(403);
      expect(requested.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    }

    // Requested as PNG and a GIF uploaded: the file is checked, not what the client says.
    const requested = await asAna<{ key: string; uploadUrl: string }>(
      'POST',
      '/api/v1/users/@me/avatar',
      { format: 'png', size: GIF.length },
    );
    expect(requested.status).toBe(200);
    const uploaded = await fetch(requested.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array(GIF),
    });
    expect(uploaded.ok).toBe(true);
    const confirmed = await asAna('PUT', '/api/v1/users/@me/avatar', { key: requested.body.key });
    expect(confirmed.status).toBe(403);
    expect(confirmed.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
  });

  it('server without a tier: no banner, no animated icon, no custom invite', async () => {
    const banner = await asAna('POST', `/api/v1/guilds/${server.id}/banner`, {
      format: 'png',
      size: 1000,
    });
    expect(banner.status).toBe(403);
    expect(banner.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    const confirmBanner = await asAna('PUT', `/api/v1/guilds/${server.id}/banner`, {
      key: `pending/banners-de-servidor/${server.id}/1.png`,
    });
    expect(confirmBanner.status).toBe(403);
    expect(confirmBanner.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    const icon = await asAna('POST', `/api/v1/guilds/${server.id}/icon`, {
      format: 'gif',
      size: 1000,
    });
    expect(icon.status).toBe(403);
    expect(icon.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    const customInvite = await asAna('PUT', `/api/v1/guilds/${server.id}/custom-invite`, {
      code: `gratis-${Date.now().toString(36)}`,
    });
    expect(customInvite.status).toBe(403);
    expect(customInvite.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
  });

  it("emojis: with the free plan's 25 in place no other is uploaded", async () => {
    await db.insert(schema.guildEmojis).values(
      Array.from({ length: FREE_ENTITLEMENTS.maxEmojis }, (_, i) => ({
        id: generate(),
        guildId: BigInt(server.id),
        name: `relleno_${String(i)}`,
        userId: BigInt(ana.id),
      })),
    );
    const requested = await asAna('POST', `/api/v1/guilds/${server.id}/emojis/upload`, {
      format: 'png',
      size: 100,
      ...EXTRA,
    });
    expect(requested.status).toBe(403);
    expect(requested.body.code).toBe(ErrorCode.EMOJI_LIMIT_REACHED);
  });

  it("tickets: one panel without a tier; the second isn't published", async () => {
    const panel = (title: string) =>
      asAna('POST', `/api/v1/guilds/${server.id}/ticket-panels`, {
        channelId: server.systemChannelId,
        title,
        options: [{ id: 'soporte', label: 'Soporte' }],
      });
    expect((await panel('Uno')).status).toBe(201);
    const second = await panel('Dos');
    expect(second.status).toBe(403);
    expect(second.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    expect(second.body.details?.['max']).toBe(FREE_ENTITLEMENTS.maxTicketPanels);
  });

  it("channels: with the server's 200, no other is created", async () => {
    const other = await createServer(asAna, 'Lleno');
    const existing = (
      await db
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.guildId, BigInt(other.id)))
        .limit(FREE_ENTITLEMENTS.maxChannels)
    ).length;
    await db.insert(schema.channels).values(
      Array.from({ length: FREE_ENTITLEMENTS.maxChannels - existing }, (_, i) => ({
        id: generate(),
        guildId: BigInt(other.id),
        type: 'text' as const,
        name: `relleno-${String(i)}`,
        position: existing + i,
      })),
    );
    const channel = await asAna('POST', `/api/v1/guilds/${other.id}/channels`, {
      type: 'text',
      name: 'uno-mas',
      ...EXTRA,
    });
    expect(channel.status).toBe(400);
    expect(channel.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
  });

  it("Pro's Tier 1 and the Overture Pass perks, without having them", async () => {
    const boost = await asAna('PUT', '/api/v1/billing/boost', { guildId: server.id });
    expect(boost.status).toBe(403);
    expect(boost.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    for (const [method, path, body] of [
      ['PUT', '/api/v1/overture/me/server', { guildId: server.id }],
      ['POST', '/api/v1/overture/me/server/join', undefined],
      ['PATCH', '/api/v1/overture/me', { showBadge: true }],
    ] as const) {
      const response = await asAna(method, path, body);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe(ErrorCode.UNKNOWN_OVERTURE_PASS);
    }
    // The server still has no tier.
    const [guild] = await db
      .select({ tier: schema.guilds.tier })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(server.id)))
      .limit(1);
    expect(guild?.tier).toBe(0);
  });
});
