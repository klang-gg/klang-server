import { eq, schema } from '@klang/db';
import { ErrorCode, MAX_BANNER_BYTES, type PublicUser, type ServerMeta } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Banners against the real API (the one in `.env`) and the development storage: who can
 * upload what, that animated ones are paid, that the size is signed and that the server's
 * travels in `GUILD_UPDATE` and stays stored even if the tier drops.
 *
 * Needs the infrastructure and the API running. Plans are given as the staff gives them
 * (`plan_grants`), with the staff seat and 2FA set in the database, as in billing.test.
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
  readonly maxBytes: number;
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
      username: `b${suffix}`,
      displayName: 'Banner',
      email: `b${suffix}@ejemplo.com`,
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

describe('banners', () => {
  let admin: User;
  let ana: User;
  let asAna: ReturnType<typeof asUser>;
  let asAdmin: ReturnType<typeof asUser>;
  let server: string;
  const subscriber = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: unknown }[] = [];

  beforeAll(async () => {
    [admin, ana] = await Promise.all([createUser(), createUser()]);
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
    asAdmin = asUser(admin, ADMIN);
    asAna = asUser(ana);
    const created = await asAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'Con banner' });
    server = created.body.id;

    await subscriber.subscribe(`guild:${server}`);
    subscriber.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown });
    });
  }, 30_000);

  afterAll(async () => {
    subscriber.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('profile', () => {
    it('an anonymous account cannot: it is asked to register', async () => {
      const anonymous = asUser(await createUser(false));
      const request = await anonymous('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: PNG.length,
      });
      expect(request.status).toBe(403);
      expect(request.body.code).toBe(ErrorCode.ACCOUNT_NOT_CLAIMED);
    });

    it('static, anyone registered: it stays on their profile and can be removed', async () => {
      const request = await asAna<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: PNG.length,
      });
      expect(request.status).toBe(200);
      // It's uploaded to `pending/`, which the lifecycle rule deletes if it isn't confirmed.
      expect(request.body.key.startsWith(`pending/banners/${ana.id}/`)).toBe(true);
      expect((await upload(request.body, PNG, 'image/png')).ok).toBe(true);

      const set = await asAna<PublicUser>('PUT', '/api/v1/users/@me/banner', {
        key: request.body.key,
      });
      expect(set.status).toBe(200);
      // Confirming moves it out of `pending/` to its place.
      expect(set.body.bannerUrl).toMatch(/\/banners\/\d+\/\d+\.png$/);
      expect(set.body.bannerUrl).not.toContain('pending/');
      // It's really served: it's what the profile will paint.
      const served = await fetch(set.body.bannerUrl ?? '');
      expect(served.ok).toBe(true);
      expect(served.headers.get('content-type')).toBe('image/png');
      // And it's no longer in `pending/`.
      const base = (set.body.bannerUrl ?? '').replace(/banners\/\d+\/\d+\.png$/, '');
      expect((await fetch(`${base}${request.body.key}`)).status).toBe(404);
      // Confirming it again isn't valid: it's no longer pending.
      const again = await asAna('PUT', '/api/v1/users/@me/banner', { key: request.body.key });
      expect(again.status).toBe(404);

      const removed = await asAna<PublicUser>('DELETE', '/api/v1/users/@me/banner');
      expect(removed.status).toBe(200);
      expect(removed.body.bannerUrl).toBeNull();
    });

    it('the size is signed: a different one from the requested cannot be uploaded', async () => {
      const request = await asAna<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: PNG.length,
      });
      const withExtra = Buffer.concat([PNG, Buffer.alloc(64)]);
      expect((await upload(request.body, withExtra, 'image/png')).ok).toBe(false);
      // And asking for more than 10 MB doesn't even get signed.
      const huge = await asAna('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: MAX_BANNER_BYTES + 1,
      });
      expect(huge.status).toBe(400);
    });

    it('animated without a plan: 403 when requesting it as GIF and when confirming it disguised as PNG', async () => {
      const gif = await asAna('POST', '/api/v1/users/@me/banner', {
        format: 'gif',
        size: GIF.length,
      });
      expect(gif.status).toBe(403);
      expect(gif.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

      // Requested as PNG and a GIF uploaded: the file is checked, not what the client said.
      const request = await asAna<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: GIF.length,
      });
      expect((await upload(request.body, GIF, 'image/png')).ok).toBe(true);
      const confirmed = await asAna('PUT', '/api/v1/users/@me/banner', { key: request.body.key });
      expect(confirmed.status).toBe(403);
      expect(confirmed.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    });

    it('with Plus, animated yes (and a GIF avatar is confirmed too)', async () => {
      const plus = await createUser();
      const asPlus = asUser(plus);
      const granted = await asAdmin('POST', '/api/admin/v1/grants', {
        userId: plus.id,
        plan: 'plus',
        until: null,
        reason: 'Prueba de banners',
      });
      expect(granted.status).toBe(201);

      const request = await asPlus<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'gif',
        size: GIF.length,
      });
      expect(request.status).toBe(200);
      expect((await upload(request.body, GIF, 'image/gif')).ok).toBe(true);
      const set = await asPlus<PublicUser>('PUT', '/api/v1/users/@me/banner', {
        key: request.body.key,
      });
      expect(set.status).toBe(200);
      expect(set.body.bannerUrl).toMatch(/\.gif$/);

      const avatar = await asPlus<Upload>('POST', '/api/v1/users/@me/avatar', {
        format: 'gif',
        size: GIF.length,
      });
      expect((await upload(avatar.body, GIF, 'image/gif')).ok).toBe(true);
      const withAvatar = await asPlus<PublicUser>('PUT', '/api/v1/users/@me/avatar', {
        key: avatar.body.key,
      });
      expect(withAvatar.status).toBe(200);
      expect(withAvatar.body.avatarUrl).toMatch(/\.gif$/);
    });

    it('someone else’s key cannot be claimed', async () => {
      const other = asUser(await createUser());
      const request = await asAna<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: PNG.length,
      });
      await upload(request.body, PNG, 'image/png');
      const stolen = await other('PUT', '/api/v1/users/@me/banner', { key: request.body.key });
      expect(stolen.status).toBe(403);
    });

    it('only what is in `pending/` is confirmed: a final key is not valid', async () => {
      const request = await asAna<Upload>('POST', '/api/v1/users/@me/banner', {
        format: 'png',
        size: PNG.length,
      });
      await upload(request.body, PNG, 'image/png');
      const notPending = request.body.key.replace(/^pending\//, '');
      const confirmed = await asAna('PUT', '/api/v1/users/@me/banner', { key: notPending });
      expect(confirmed.status).toBe(403);
    });
  });

  describe('server', () => {
    it('without a tier it cannot, not even static', async () => {
      const request = await asAna('POST', `/api/v1/guilds/${server}/banner`, {
        format: 'png',
        size: PNG.length,
      });
      expect(request.status).toBe(403);
      expect(request.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    });

    it('without MANAGE_GUILD it cannot, even if the server has a tier', async () => {
      const intruder = await createUser();
      const invite = await asAna<{ code: string }>(
        'POST',
        `/api/v1/channels/${await firstChannel()}/invites`,
        {},
      );
      await asUser(intruder)('POST', `/api/v1/invites/${invite.body.code}`);
      const granted = await giveTier();
      const request = await asUser(intruder)('POST', `/api/v1/guilds/${server}/banner`, {
        format: 'png',
        size: PNG.length,
      });
      expect(request.status).toBe(403);
      expect(request.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      await removeTier(granted);
    });

    it('with Tier 1, animated too; it travels in GUILD_UPDATE and stays when the tier drops', async () => {
      const granted = await giveTier();
      let hasTier = true;
      try {
        const request = await asAna<Upload>('POST', `/api/v1/guilds/${server}/banner`, {
          format: 'gif',
          size: GIF.length,
        });
        expect(request.status).toBe(200);
        expect(request.body.key.startsWith(`pending/banners-de-servidor/${server}/`)).toBe(true);
        expect((await upload(request.body, GIF, 'image/gif')).ok).toBe(true);

        events.length = 0;
        const set = await asAna<ServerMeta>('PUT', `/api/v1/guilds/${server}/banner`, {
          key: request.body.key,
        });
        expect(set.status).toBe(200);
        expect(set.body.bannerUrl).toMatch(/\.gif$/);
        // The event arrives through Valkey an instant after the response: we wait, rather than
        // looking just once (on CI it sometimes hadn't arrived yet).
        await expect
          .poll(() => events.find((e) => e.event === 'GUILD_UPDATE')?.data)
          .toMatchObject({ id: server, bannerUrl: set.body.bannerUrl });

        // Tier drops: it isn't deleted (docs/06). The client stops painting it because of the tier.
        await removeTier(granted);
        hasTier = false;
        const [stored] = await db
          .select({ bannerUrl: schema.guilds.bannerUrl, tier: schema.guilds.tier })
          .from(schema.guilds)
          .where(eq(schema.guilds.id, BigInt(server)))
          .limit(1);
        expect(stored).toEqual({ bannerUrl: set.body.bannerUrl, tier: 0 });

        // Without a tier it can't be changed for another, but it can be removed.
        const other = await asAna('POST', `/api/v1/guilds/${server}/banner`, {
          format: 'png',
          size: PNG.length,
        });
        expect(other.status).toBe(403);
        const removed = await asAna<ServerMeta>('DELETE', `/api/v1/guilds/${server}/banner`);
        expect(removed.status).toBe(200);
        expect(removed.body.bannerUrl).toBeNull();
      } finally {
        // If something fails halfway, the tier doesn't stay set for the next test
        // (which otherwise fails with a 409 when granting it again).
        if (hasTier) await removeTier(granted);
      }
    });

    it('the tier is checked again on confirming: if it expires in between, it is not set', async () => {
      const granted = await giveTier();
      const request = await asAna<Upload>('POST', `/api/v1/guilds/${server}/banner`, {
        format: 'png',
        size: PNG.length,
      });
      await upload(request.body, PNG, 'image/png');
      await removeTier(granted);
      const confirmed = await asAna('PUT', `/api/v1/guilds/${server}/banner`, {
        key: request.body.key,
      });
      expect(confirmed.status).toBe(403);
      expect(confirmed.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    });
  });

  async function firstChannel(): Promise<string> {
    const view = await asAna<{ channels: { id: string; type: string }[] }>(
      'GET',
      `/api/v1/guilds/${server}`,
    );
    return view.body.channels.find((c) => c.type === 'text')?.id ?? '';
  }

  async function giveTier(): Promise<string> {
    const granted = await asAdmin<{ id: string }>('POST', '/api/admin/v1/grants', {
      guildId: server,
      tier: 1,
      until: null,
      reason: 'Prueba de banners',
    });
    expect(granted.status).toBe(201);
    return granted.body.id;
  }

  async function removeTier(id: string): Promise<void> {
    const removed = await asAdmin('POST', `/api/admin/v1/grants/${id}/revoke`, {
      reason: 'Fin de la prueba',
    });
    expect(removed.status).toBe(204);
  }
});
