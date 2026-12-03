import { and, eq, schema } from '@klang/db';
import {
  ErrorCode,
  GUILD_BIO_MAX_LENGTH,
  MAX_AVATAR_BYTES,
  type GuildMember,
  type PublicUser,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The per-server profile (Klang 0.0.28, P3) against the real API (the one in `.env`) and the
 * development storage: only yours and only in servers, the same checks as the global images
 * (signed size, magic bytes, animated only with Plus or Pro), the `GUILD_MEMBER_UPDATE` to the
 * server, and the images deleted when replaced, removed, or when leaving, being kicked or banned,
 * and when the server goes.
 *
 * Needs the infrastructure and the API running. The plan is given as the staff gives it
 * (`plan_grants`), as in banners.test.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

/** A real 1×1 PNG (static) and a 1×1 GIF (a GIF counts as animated). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface WithError {
  readonly code?: number;
}

interface Upload {
  readonly uploadUrl: string;
  readonly key: string;
}

async function createUser(registered = true): Promise<User> {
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
  if (!registered) return { cookie, id: me.id };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `p${suffix}`,
      displayName: 'Perfil',
      email: `p${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function asUser(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in billing.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...origin, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** Uploads the bytes to the signed URL, like the browser. */
function upload(target: Upload, bytes: Buffer, type: string): Promise<Response> {
  return fetch(target.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': type },
    body: new Uint8Array(bytes),
  });
}

/** Whether a public URL is still served (storage answers 404 once it's deleted). */
async function served(url: string | null | undefined): Promise<boolean> {
  return (await fetch(url ?? '')).ok;
}

describe('per-server profile', () => {
  let admin: User;
  let ana: User;
  let bob: User;
  let asAna: ReturnType<typeof asUser>;
  let asBob: ReturnType<typeof asUser>;
  let asAdmin: ReturnType<typeof asUser>;
  let server: string;
  let other: string;
  const subscriber = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; event: string; data: unknown }[] = [];

  /** Bob's avatar in `guildId`, through the whole path: ask, upload, confirm. */
  async function setImage(
    as: ReturnType<typeof asUser>,
    guildId: string,
    image: 'avatar' | 'banner',
    bytes: Buffer = PNG,
    format: 'png' | 'gif' = 'png',
  ) {
    const request = await as<Upload>('POST', `/api/v1/guilds/${guildId}/members/@me/${image}`, {
      format,
      size: bytes.length,
    });
    expect(request.status).toBe(200);
    expect((await upload(request.body, bytes, `image/${format}`)).ok).toBe(true);
    return as<GuildMember & WithError>('PUT', `/api/v1/guilds/${guildId}/members/@me/${image}`, {
      key: request.body.key,
    });
  }

  async function createServer(name: string): Promise<string> {
    const created = await asAna<{ id: string }>('POST', '/api/v1/guilds', { name });
    return created.body.id;
  }

  async function join(user: User, guildId: string): Promise<void> {
    const view = await asAna<{ channels: { id: string; type: string }[] }>(
      'GET',
      `/api/v1/guilds/${guildId}`,
    );
    const channel = view.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${channel}/invites`, {});
    const joined = await asUser(user)('POST', `/api/v1/invites/${invite.body.code}`);
    expect(joined.status).toBeLessThan(300);
  }

  beforeAll(async () => {
    [admin, ana, bob] = await Promise.all([createUser(), createUser(), createUser()]);
    await db.insert(schema.staffMembers).values({ userId: BigInt(admin.id), role: 'admin' });
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, BigInt(admin.id)));
    await db
      .update(schema.sessions)
      .set({ twoFactorVerifiedAt: new Date() })
      .where(eq(schema.sessions.userId, BigInt(admin.id)));
    asAdmin = asUser(admin, ADMIN);
    asAna = asUser(ana);
    asBob = asUser(bob);
    server = await createServer('Con perfiles');
    other = await createServer('Otro');
    await join(bob, server);
    await join(bob, other);

    await subscriber.subscribe(`guild:${server}`, `guild:${other}`);
    subscriber.on('message', (channel: string, message: string) => {
      events.push({ channel, ...(JSON.parse(message) as { event: string; data: unknown }) });
    });
  }, 30_000);

  // Each test starts with its upload and profile limits empty: the whole file uploads more than
  // ten a minute (`upload`), and that limit isn't what is tested here.
  beforeEach(async () => {
    for (const pattern of ['rl:upload:*', 'rl:guild-profile:*']) {
      const keys = await valkey.keys(pattern);
      if (keys.length > 0) await valkey.del(...keys);
    }
  });

  afterAll(async () => {
    subscriber.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('an avatar in one server: stored under its prefix, announced there, and nowhere else', async () => {
    events.length = 0;
    const set = await setImage(asBob, server, 'avatar');
    expect(set.status).toBe(200);
    expect(set.body.avatarUrl).toMatch(
      new RegExp(`/guild-avatars/${server}/${bob.id}/\\d+\\.png$`),
    );
    expect(await served(set.body.avatarUrl)).toBe(true);
    // The global one doesn't change.
    expect(set.body.user.avatarUrl).toBeNull();
    const me = await asBob<PublicUser>('GET', '/api/v1/users/@me');
    expect(me.body.avatarUrl).toBeNull();

    // The whole server learns, like with a nickname; the other server, nothing.
    await expect
      .poll(() => events.find((e) => e.event === 'GUILD_MEMBER_UPDATE')?.data)
      .toMatchObject({ guildId: server, user: { id: bob.id }, avatarUrl: set.body.avatarUrl });
    expect(events.some((e) => e.channel === `guild:${other}`)).toBe(false);

    // In the other server, still the global one.
    const [row] = await db
      .select({ avatarUrl: schema.guildMembers.avatarUrl })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, BigInt(other)),
          eq(schema.guildMembers.userId, BigInt(bob.id)),
        ),
      )
      .limit(1);
    expect(row).toEqual({ avatarUrl: null });
  });

  it('replacing it deletes the previous file; removing it goes back to the global one', async () => {
    const first = await setImage(asBob, server, 'avatar');
    const second = await setImage(asBob, server, 'avatar');
    expect(second.body.avatarUrl).not.toBe(first.body.avatarUrl);
    expect(await served(first.body.avatarUrl)).toBe(false);
    expect(await served(second.body.avatarUrl)).toBe(true);

    events.length = 0;
    const removed = await asBob<GuildMember>(
      'DELETE',
      `/api/v1/guilds/${server}/members/@me/avatar`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.avatarUrl).toBeNull();
    expect(await served(second.body.avatarUrl)).toBe(false);
    await expect
      .poll(() => events.find((e) => e.event === 'GUILD_MEMBER_UPDATE')?.data)
      .toMatchObject({ user: { id: bob.id }, avatarUrl: null });

    // Removing it again neither writes nor announces.
    events.length = 0;
    const again = await asBob('DELETE', `/api/v1/guilds/${server}/members/@me/avatar`);
    expect(again.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events).toEqual([]);
  });

  it('a bio of its own, up to 190 characters; null or empty goes back to the global one', async () => {
    const set = await asBob<GuildMember>('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, {
      bio: '  Aquí soy el de los mapas  ',
    });
    expect(set.status).toBe(200);
    expect(set.body.bio).toBe('Aquí soy el de los mapas');

    const tooLong = await asBob('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, {
      bio: 'a'.repeat(GUILD_BIO_MAX_LENGTH + 1),
    });
    expect(tooLong.status).toBe(400);
    // Only the bio: the images have their own routes.
    const extra = await asBob('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, {
      bio: 'x',
      avatarUrl: 'https://example.com/a.png',
    });
    expect(extra.status).toBe(400);

    const reset = await asBob<GuildMember>(
      'PATCH',
      `/api/v1/guilds/${server}/members/@me/profile`,
      { bio: '' },
    );
    expect(reset.body.bio).toBeNull();
  });

  it('only in servers: not in a DM, nor where you are not', async () => {
    const dm = await asBob<{ guildId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [ana.id],
    });
    expect(dm.status).toBe(200);
    const inDm = await asBob('PATCH', `/api/v1/guilds/${dm.body.guildId}/members/@me/profile`, {
      bio: 'No',
    });
    expect(inDm.status).toBe(404);
    expect(inDm.body.code).toBe(ErrorCode.UNKNOWN_GUILD);
    const avatarInDm = await asBob('POST', `/api/v1/guilds/${dm.body.guildId}/members/@me/avatar`, {
      format: 'png',
      size: PNG.length,
    });
    expect(avatarInDm.status).toBe(404);

    const stranger = asUser(await createUser());
    const outside = await stranger('POST', `/api/v1/guilds/${server}/members/@me/avatar`, {
      format: 'png',
      size: PNG.length,
    });
    expect(outside.status).toBe(404);
    const bioOutside = await stranger('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, {
      bio: 'Hola',
    });
    expect(bioOutside.status).toBe(404);
  });

  it('only yours: someone else’s key is not claimed, and there is no route for another member', async () => {
    const request = await asBob<Upload>('POST', `/api/v1/guilds/${server}/members/@me/avatar`, {
      format: 'png',
      size: PNG.length,
    });
    await upload(request.body, PNG, 'image/png');
    // Ana confirms Bob's upload in the same server: the key isn't under her prefix.
    const stolen = await asAna('PUT', `/api/v1/guilds/${server}/members/@me/avatar`, {
      key: request.body.key,
    });
    expect(stolen.status).toBe(403);
    // Nor from another server: the prefix carries the server too.
    const elsewhere = await asBob('PUT', `/api/v1/guilds/${other}/members/@me/avatar`, {
      key: request.body.key,
    });
    expect(elsewhere.status).toBe(403);
    // Someone else's profile can't be set, not even by the owner.
    const notMine = await asAna('PATCH', `/api/v1/guilds/${server}/members/${bob.id}/profile`, {
      bio: 'x',
    });
    expect(notMine.status).toBe(404);
  });

  it('the same checks as the global images: size signed, magic bytes, dimensions', async () => {
    const huge = await asBob('POST', `/api/v1/guilds/${server}/members/@me/avatar`, {
      format: 'png',
      size: MAX_AVATAR_BYTES + 1,
    });
    expect(huge.status).toBe(400);

    const request = await asBob<Upload>('POST', `/api/v1/guilds/${server}/members/@me/avatar`, {
      format: 'png',
      size: PNG.length,
    });
    expect(request.body.key.startsWith(`pending/guild-avatars/${server}/${bob.id}/`)).toBe(true);
    // More bytes than signed: storage refuses it.
    expect(
      (await upload(request.body, Buffer.concat([PNG, Buffer.alloc(8)]), 'image/png')).ok,
    ).toBe(false);

    // Something that isn't an image, with the declared size: the bytes are read on confirming.
    const fake = Buffer.from('<html>not an image</html>');
    const disguised = await asBob<Upload>('POST', `/api/v1/guilds/${server}/members/@me/banner`, {
      format: 'png',
      size: fake.length,
    });
    expect((await upload(disguised.body, fake, 'image/png')).ok).toBe(true);
    const confirmed = await asBob('PUT', `/api/v1/guilds/${server}/members/@me/banner`, {
      key: disguised.body.key,
    });
    expect(confirmed.status).toBe(400);
    expect(confirmed.body.code).toBe(ErrorCode.INVALID_BODY);
  });

  it('animated without a plan: refused as GIF and when a GIF is disguised as PNG', async () => {
    for (const image of ['avatar', 'banner'] as const) {
      const gif = await asBob('POST', `/api/v1/guilds/${server}/members/@me/${image}`, {
        format: 'gif',
        size: GIF.length,
      });
      expect(gif.status).toBe(403);
      expect(gif.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

      const request = await asBob<Upload>('POST', `/api/v1/guilds/${server}/members/@me/${image}`, {
        format: 'png',
        size: GIF.length,
      });
      expect((await upload(request.body, GIF, 'image/png')).ok).toBe(true);
      const confirmed = await asBob('PUT', `/api/v1/guilds/${server}/members/@me/${image}`, {
        key: request.body.key,
      });
      expect(confirmed.status).toBe(403);
      expect(confirmed.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    }
  });

  it('with Plus, animated yes, marked with `a_` like the global ones', async () => {
    const plus = await createUser();
    await join(plus, server);
    const granted = await asAdmin('POST', '/api/admin/v1/grants', {
      userId: plus.id,
      plan: 'plus',
      until: null,
      reason: 'Prueba del perfil por servidor',
    });
    expect(granted.status).toBe(201);
    const asPlus = asUser(plus);
    const avatar = await setImage(asPlus, server, 'avatar', GIF, 'gif');
    expect(avatar.status).toBe(200);
    expect(avatar.body.avatarUrl).toMatch(/\/a_\d+\.gif$/);
    const banner = await setImage(asPlus, server, 'banner', GIF, 'gif');
    expect(banner.status).toBe(200);
    expect(banner.body.bannerUrl).toMatch(/\/a_\d+\.gif$/);
    // Removing an animated one deletes it too (`imageKeyOf` with the `a_`).
    await asPlus('DELETE', `/api/v1/guilds/${server}/members/@me/avatar`);
    expect(await served(avatar.body.avatarUrl)).toBe(false);
  });

  it('a guest can have an avatar here but not a banner, like the global ones', async () => {
    const guest = await createUser(false);
    await join(guest, server);
    const asGuest = asUser(guest);
    const avatar = await setImage(asGuest, server, 'avatar');
    expect(avatar.status).toBe(200);
    const banner = await asGuest('POST', `/api/v1/guilds/${server}/members/@me/banner`, {
      format: 'png',
      size: PNG.length,
    });
    expect(banner.status).toBe(403);
    expect(banner.body.code).toBe(ErrorCode.ACCOUNT_NOT_CLAIMED);
  });

  it('leaving, being kicked or banned deletes the images; the server going, too', async () => {
    // Leaving.
    const leaver = await createUser();
    await join(leaver, server);
    const asLeaver = asUser(leaver);
    const leaverAvatar = await setImage(asLeaver, server, 'avatar');
    const leaverBanner = await setImage(asLeaver, server, 'banner');
    expect(await served(leaverBanner.body.bannerUrl)).toBe(true);
    expect((await asLeaver('DELETE', `/api/v1/guilds/${server}/members/@me`)).status).toBe(204);
    expect(await served(leaverAvatar.body.avatarUrl)).toBe(false);
    expect(await served(leaverBanner.body.bannerUrl)).toBe(false);

    // Kicked.
    const kicked = await createUser();
    await join(kicked, server);
    const kickedAvatar = await setImage(asUser(kicked), server, 'avatar');
    expect((await asAna('DELETE', `/api/v1/guilds/${server}/members/${kicked.id}`)).status).toBe(
      204,
    );
    expect(await served(kickedAvatar.body.avatarUrl)).toBe(false);

    // Banned.
    const banned = await createUser();
    await join(banned, server);
    const bannedBanner = await setImage(asUser(banned), server, 'banner');
    expect((await asAna('PUT', `/api/v1/guilds/${server}/bans/${banned.id}`, {})).status).toBe(204);
    expect(await served(bannedBanner.body.bannerUrl)).toBe(false);

    // The whole server deleted.
    const doomed = await createServer('Se borra');
    await join(bob, doomed);
    const doomedAvatar = await setImage(asBob, doomed, 'avatar');
    expect(await served(doomedAvatar.body.avatarUrl)).toBe(true);
    const deleted = await asAna('DELETE', `/api/v1/guilds/${doomed}`);
    expect(deleted.status).toBeLessThan(300);
    expect(await served(doomedAvatar.body.avatarUrl)).toBe(false);
  });

  it('the export carries them', async () => {
    await setImage(asBob, server, 'avatar');
    await asBob('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, { bio: 'Para exportar' });
    const response = await fetch(`${API}/api/v1/users/@me/export`, {
      headers: { ...WEB, cookie: bob.cookie },
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as {
      memberships: {
        id: string;
        avatarUrl: string | null;
        bannerUrl: string | null;
        bio: string | null;
      }[];
    };
    const here = data.memberships.find((m) => m.id === server);
    expect(here?.avatarUrl).toMatch(/guild-avatars/);
    expect(here?.bio).toBe('Para exportar');
    expect(here).toHaveProperty('bannerUrl');
  });
});
