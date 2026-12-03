import { and, desc, eq, schema } from '@klang/db';
import { ErrorCode, type AdminReport, type PublicUser, type ServerMeta } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * What staff remove from what is shown in public (docs/09, moderating public content), against
 * the real API (the one in `.env`) and the development storage: a profile's avatar,
 * banner, bio and name; a server's icon and banner.
 *
 * For each one: who can (anyone on staff with 2FA; nobody else), that the reason is
 * required, that it stays in the staff log with what was there, that the image is no longer
 * served (it's deleted from storage, not only from the row) and that the change is
 * broadcast at once (`USER_PROFILE_UPDATE` or `GUILD_UPDATE`).
 *
 * Needs the infrastructure and the API running. Staff is granted in the database, with 2FA
 * marked, as in banners.test and cobro.test.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

/** A real 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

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

interface Event {
  readonly event: string;
  readonly data: Record<string, unknown>;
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
      username: `m${suffix}`,
      displayName: 'Persona',
      email: `m${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function as(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response, as in cobro.test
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

async function staffMember(role: 'moderator' | 'admin', with2fa = true): Promise<User> {
  const person = await createUser();
  await db.insert(schema.staffMembers).values({ userId: BigInt(person.id), role });
  if (with2fa) {
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, BigInt(person.id)));
    // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
    await db
      .update(schema.sessions)
      .set({ twoFactorVerifiedAt: new Date() })
      .where(eq(schema.sessions.userId, BigInt(person.id)));
  }
  return person;
}

/**
 * The body of a removal from 0.0.22: a light decision with a catalog code and the internal
 * note (≥ 10), which is also the log row's `reason` (docs/02, removing content).
 */
function decision(internalNote: string, reasonCode = 'spam', extra: Record<string, unknown> = {}) {
  return { reasonCode, internalNote, ...extra };
}

/** The last staff log row for that action on that target. */
async function lastLogEntry(action: string, targetId: string) {
  const [row] = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.action, action as (typeof schema.staffAction.enumValues)[number]),
        eq(schema.staffAuditLogs.targetId, BigInt(targetId)),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(1);
  return row;
}

describe('moderating public content', () => {
  let admin: User;
  let moderator: User;
  let ana: User;
  let byAna: ReturnType<typeof as>;
  let byModerator: ReturnType<typeof as>;
  let guild: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: Event[] = [];

  /** Uploads an image the app's way: request, upload to the signed URL and confirm. */
  async function uploadImage<T>(route: string, withSize: boolean): Promise<T> {
    const requested = await byAna<Upload>('POST', route, {
      format: 'png',
      ...(withSize ? { size: PNG.length } : {}),
    });
    expect(requested.status).toBe(200);
    const upload = await fetch(requested.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array(PNG),
    });
    expect(upload.ok).toBe(true);
    const set = await byAna<T>('PUT', route, { key: requested.body.key });
    expect(set.status).toBe(200);
    return set.body;
  }

  /** Waits for an event matching the condition to arrive through Valkey. */
  async function waitForEvent(
    name: string,
    matches: (data: Record<string, unknown>) => boolean,
  ): Promise<Event> {
    for (let i = 0; i < 40; i++) {
      const seen = events.find((e) => e.event === name && matches(e.data));
      if (seen) return seen;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${name} has not arrived.`);
  }

  beforeAll(async () => {
    [admin, moderator, ana] = await Promise.all([
      staffMember('admin'),
      staffMember('moderator'),
      createUser(),
    ]);
    byAna = as(ana);
    byModerator = as(moderator, ADMIN);
    const created = await byAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'Escaparate' });
    guild = created.body.id;

    // Through the server's channel arrive both its GUILD_UPDATE and the profile of Ana, who
    // is inside (USER_PROFILE_UPDATE goes through the person's guilds).
    await listener.subscribe(`guild:${guild}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as Event);
    });
  }, 30_000);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('who can', () => {
    it('nobody outside staff, nor someone on staff without 2FA', async () => {
      const outsider = await as(ana, ADMIN)(
        'POST',
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        decision('Me lo quito yo'),
      );
      expect(outsider.status).toBe(403);
      expect(outsider.body.code).toBe(ErrorCode.NOT_STAFF);

      const without2fa = as(await staffMember('moderator', false), ADMIN);
      const attempt = await without2fa(
        'POST',
        `/api/admin/v1/guilds/${guild}/banner/remove`,
        decision('Inapropiado para todos'),
      );
      expect(attempt.status).toBe(403);
      expect(attempt.body.code).toBe(ErrorCode.TWO_FACTOR_REQUIRED);
    });

    it('the reason is required: a catalog code and the internal note', async () => {
      for (const route of [
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        `/api/admin/v1/users/${ana.id}/bio/remove`,
        `/api/admin/v1/guilds/${guild}/icon/remove`,
      ]) {
        expect((await byModerator('POST', route, {})).status).toBe(400);
        expect((await byModerator('POST', route, decision('  '))).status).toBe(400);
        // The free text of before 0.0.22 isn't a decision.
        expect((await byModerator('POST', route, { reason: 'Inapropiado' })).status).toBe(400);
      }
    });

    it("what doesn't exist, or a DM (which is not a server): 404", async () => {
      const nobody = await byModerator(
        'POST',
        '/api/admin/v1/users/1/banner/remove',
        decision('Inapropiado para todos'),
      );
      expect(nobody.status).toBe(404);
      expect(nobody.body.code).toBe(ErrorCode.UNKNOWN_USER);

      const [dm] = await db
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(eq(schema.guilds.type, 'dm'))
        .limit(1);
      if (!dm) return;
      const attempt = await byModerator(
        'POST',
        `/api/admin/v1/guilds/${dm.id.toString()}/icon/remove`,
        decision('Inapropiado para todos'),
      );
      expect(attempt.status).toBe(404);
      expect(attempt.body.code).toBe(ErrorCode.UNKNOWN_GUILD);
    });
  });

  describe('of a profile', () => {
    it('the banner: a moderator removes it, it is logged, it stops being served and reaches the rest', async () => {
      const withBanner = await uploadImage<PublicUser>('/api/v1/users/@me/banner', true);
      const url = withBanner.bannerUrl ?? '';
      expect((await fetch(url)).ok).toBe(true);

      // A code that doesn't allow removing content: 400, and nothing is removed.
      const wrongCode = await byModerator(
        'POST',
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        decision('Banner con contenido ofensivo', 'underage'),
      );
      expect(wrongCode.status).toBe(400);
      expect((await fetch(url)).ok).toBe(true);

      events.length = 0;
      const removed = await byModerator<{ decision: string }>(
        'POST',
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        decision('Banner con contenido ofensivo', 'hate_speech'),
      );
      expect(removed.status).toBe(201);
      // A light decision with its notice to her (docs/02, removing content).
      const [made] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(removed.body.decision)))
        .limit(1);
      expect(made).toMatchObject({
        type: 'content_removal',
        reasonCode: 'hate_speech',
        userId: BigInt(ana.id),
        noticeRecipientId: BigInt(ana.id),
      });
      expect(made?.facts).toMatchObject({ kind: 'banner' });
      expect(made?.notice).toMatchObject({ title: expect.stringMatching(/banner/i) as unknown });

      const [row] = await db
        .select({ bannerUrl: schema.users.bannerUrl })
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(ana.id)))
        .limit(1);
      expect(row?.bannerUrl).toBeNull();
      // Deleted from storage: the URL someone saved no longer serves the image.
      expect((await fetch(url)).status).toBe(404);

      const entry = await lastLogEntry('banner_remove', ana.id);
      expect(entry).toMatchObject({
        staffId: BigInt(moderator.id),
        targetType: 'user',
        reason: 'Banner con contenido ofensivo',
      });
      expect(entry?.details).toMatchObject({
        before: url,
        deletedFromStorage: true,
        decision: removed.body.decision,
        reasonCode: 'hate_speech',
      });

      const notice = await waitForEvent('USER_PROFILE_UPDATE', (d) => d['id'] === ana.id);
      expect(notice.data['bannerUrl']).toBeNull();
    });

    it('if there was no banner anymore, nothing is done or logged', async () => {
      const before = await lastLogEntry('banner_remove', ana.id);
      const again = await byModerator(
        'POST',
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        decision('Otra vez el banner'),
      );
      expect(again.status).toBe(204);
      expect((await lastLogEntry('banner_remove', ana.id))?.id).toBe(before?.id);
    });

    it('the avatar: it is also deleted from storage', async () => {
      const withAvatar = await uploadImage<PublicUser>('/api/v1/users/@me/avatar', true);
      const url = withAvatar.avatarUrl ?? '';
      events.length = 0;
      const removed = await byModerator(
        'POST',
        `/api/admin/v1/users/${ana.id}/avatar/remove`,
        decision('Avatar ofensivo para todos', 'hate_speech'),
      );
      expect(removed.status).toBe(201);
      expect((await fetch(url)).status).toBe(404);
      expect((await lastLogEntry('avatar_remove', ana.id))?.details).toMatchObject({
        before: url,
        deletedFromStorage: true,
      });
      // The upload's notice may arrive after emptying `events`: we wait for the removal's,
      // the one that no longer carries an avatar, and not the first one of Ana's to show up.
      const notice = await waitForEvent(
        'USER_PROFILE_UPDATE',
        (d) => d['id'] === ana.id && d['avatarUrl'] === null,
      );
      expect(notice.data['avatarUrl']).toBeNull();
    });

    it('the bio and the display name: emptied, and it goes back to being their username', async () => {
      const set = await byAna<PublicUser>('PATCH', '/api/v1/users/@me', {
        displayName: 'Nombre ofensivo',
        bio: 'Biografía ofensiva',
      });
      expect(set.status).toBe(200);

      events.length = 0;
      expect(
        (
          await byModerator(
            'POST',
            `/api/admin/v1/users/${ana.id}/bio/remove`,
            decision('Biografía con insultos', 'harassment'),
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await byModerator(
            'POST',
            `/api/admin/v1/users/${ana.id}/display-name/remove`,
            decision('Nombre con insultos', 'offensive_name'),
          )
        ).status,
      ).toBe(201);

      const [row] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(ana.id)))
        .limit(1);
      expect(row?.bio).toBeNull();
      expect(row?.displayName).toBe(row?.username);
      expect((await lastLogEntry('bio_remove', ana.id))?.details).toMatchObject({
        before: 'Biografía ofensiva',
      });
      expect((await lastLogEntry('display_name_reset', ana.id))?.details).toMatchObject({
        before: 'Nombre ofensivo',
      });
      await waitForEvent(
        'USER_PROFILE_UPDATE',
        (d) => d['id'] === ana.id && d['displayName'] === row?.username && d['bio'] === null,
      );
    });

    it('from a report: it brings how the profile is now and the report stays in the log', async () => {
      await uploadImage<PublicUser>('/api/v1/users/@me/banner', true);
      const witness = await createUser();
      const report = await as(witness)<{ id: string }>('POST', '/api/v1/reports', {
        targetType: 'user',
        userId: ana.id,
        reason: 'harassment',
      });
      expect(report.status).toBe(201);

      const seen = await byModerator<AdminReport>('GET', `/api/admin/v1/reports/${report.body.id}`);
      expect(seen.body.profileNow?.bannerUrl).toMatch(/\/banners\//);
      // The copy from when it was reported carries the banner too (the evidence, if she
      // changes it).
      expect(seen.body.snapshot?.user?.bannerUrl).toBe(seen.body.profileNow?.bannerUrl);
      expect(seen.body.serverNow).toBeNull();

      const removed = await byModerator(
        'POST',
        `/api/admin/v1/users/${ana.id}/banner/remove`,
        decision('Contenido reportado por acoso', 'harassment', { reportId: report.body.id }),
      );
      expect(removed.status).toBe(201);
      expect((await lastLogEntry('banner_remove', ana.id))?.details).toMatchObject({
        report: report.body.id,
      });
      const after = await byModerator<AdminReport>(
        'GET',
        `/api/admin/v1/reports/${report.body.id}`,
      );
      expect(after.body.profileNow?.bannerUrl).toBeNull();
    });
  });

  describe('of a server', () => {
    it('the banner, even if the server no longer has a tier: GUILD_UPDATE and it stops being served', async () => {
      const byAdmin = as(admin, ADMIN);
      const granted = await byAdmin<{ id: string }>('POST', '/api/admin/v1/grants', {
        guildId: guild,
        tier: 1,
        until: null,
        reason: 'Prueba de moderar banners',
      });
      expect(granted.status).toBe(201);
      const withBanner = await uploadImage<ServerMeta>(`/api/v1/guilds/${guild}/banner`, true);
      const url = withBanner.bannerUrl ?? '';
      // Without a tier it stays stored and isn't shown (docs/06), but it can still be removed.
      await byAdmin('POST', `/api/admin/v1/grants/${granted.body.id}/revoke`, { reason: 'Fin' });

      events.length = 0;
      const removed = await byModerator<{ decision: string }>(
        'POST',
        `/api/admin/v1/guilds/${guild}/banner/remove`,
        decision('Banner con símbolos de odio', 'hate_speech'),
      );
      expect(removed.status).toBe(201);
      // The notice goes to its owner (docs/02, `notice_recipient_id`).
      const [made] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(removed.body.decision)))
        .limit(1);
      expect(made).toMatchObject({
        type: 'content_removal',
        guildId: BigInt(guild),
        noticeRecipientId: BigInt(ana.id),
      });
      expect(made?.facts).toMatchObject({ kind: 'guild_banner', server: 'Escaparate' });
      expect((await fetch(url)).status).toBe(404);

      const entry = await lastLogEntry('guild_banner_remove', guild);
      expect(entry).toMatchObject({
        staffId: BigInt(moderator.id),
        targetType: 'guild',
        reason: 'Banner con símbolos de odio',
      });
      expect(entry?.details).toMatchObject({ before: url, deletedFromStorage: true });

      const notice = await waitForEvent('GUILD_UPDATE', (d) => d['id'] === guild);
      expect(notice.data['bannerUrl']).toBeNull();
    });

    it('the icon: GUILD_UPDATE, it stops being served and the detail page shows it', async () => {
      const withIcon = await uploadImage<ServerMeta>(`/api/v1/guilds/${guild}/icon`, true);
      const url = withIcon.iconUrl ?? '';
      const detail = await byModerator<{ iconUrl: string | null; bannerUrl: string | null }>(
        'GET',
        `/api/admin/v1/guilds/${guild}`,
      );
      expect(detail.body).toMatchObject({ iconUrl: url, bannerUrl: null });

      events.length = 0;
      const removed = await byModerator(
        'POST',
        `/api/admin/v1/guilds/${guild}/icon/remove`,
        decision('Icono ofensivo para todos', 'hate_speech'),
      );
      expect(removed.status).toBe(201);
      expect((await fetch(url)).status).toBe(404);
      expect((await lastLogEntry('guild_icon_remove', guild))?.details).toMatchObject({
        before: url,
      });
      const notice = await waitForEvent('GUILD_UPDATE', (d) => d['id'] === guild);
      expect(notice.data['iconUrl']).toBeNull();
    });

    it('from a server report: it brings its current icon and banner', async () => {
      const witness = await createUser();
      const view = await byAna<{ channels: { id: string; type: string }[] }>(
        'GET',
        `/api/v1/guilds/${guild}`,
      );
      const general = view.body.channels.find((c) => c.type === 'text')?.id ?? '';
      const invite = await byAna<{ code: string }>(
        'POST',
        `/api/v1/channels/${general}/invites`,
        {},
      );
      await as(witness)('POST', `/api/v1/invites/${invite.body.code}`);
      const report = await as(witness)<{ id: string }>('POST', '/api/v1/reports', {
        targetType: 'guild',
        guildId: guild,
        reason: 'other',
      });
      expect(report.status).toBe(201);
      const seen = await byModerator<AdminReport>('GET', `/api/admin/v1/reports/${report.body.id}`);
      expect(seen.body.serverNow).toMatchObject({
        id: guild,
        name: 'Escaparate',
        iconUrl: null,
        bannerUrl: null,
      });
      expect(seen.body.profileNow).toBeNull();
    });
  });
});
