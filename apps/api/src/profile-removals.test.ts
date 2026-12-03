import { and, desc, eq, schema } from '@klang/db';
import {
  ErrorCode,
  type AdminUserDetail,
  type DecisionNoticeContent,
  type GuildMember,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The staff removing the profile pieces of Klang 0.0.28 (docs/18, removing something of a profile),
 * against the real API of the `.env` and the development storage: the pronouns and the links
 * (P2, P5) and someone's avatar, banner and bio in one server (P3). Only the staff, never about
 * the staff; a decision with its notice (which names the server), the image deleted from storage,
 * the evidence path in a restricted case, the staff log, the `GUILD_MEMBER_UPDATE`, and the
 * person's page in the panel listing them.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const NOTE = 'Seen in the profile, against the rules.';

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
      username: `r${suffix}`,
      displayName: 'Removal',
      email: `r${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in webhooks.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

const decision = (reasonCode = 'spam', extra: Record<string, unknown> = {}) => ({
  reasonCode,
  internalNote: NOTE,
  ...extra,
});

/** The notice the person got for a decision. */
async function noticeOf(decisionId: string): Promise<DecisionNoticeContent | null> {
  const [row] = await db
    .select({ notice: schema.platformSanctions.notice, type: schema.platformSanctions.type })
    .from(schema.platformSanctions)
    .where(eq(schema.platformSanctions.id, BigInt(decisionId)))
    .limit(1);
  expect(row?.type).toBe('content_removal');
  return (row?.notice as DecisionNoticeContent | null) ?? null;
}

async function lastLog(userId: string) {
  const [row] = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.targetType, 'user'),
        eq(schema.staffAuditLogs.targetId, BigInt(userId)),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(1);
  return row;
}

async function memberRow(guildId: string, userId: string) {
  const [row] = await db
    .select()
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row;
}

describe('the staff removes the 0.0.28 profile pieces', () => {
  let ana: User;
  let bob: User;
  let moderator: User;
  let otherStaff: User;
  let server: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; event: string | undefined; data: unknown }[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, bob, moderator, otherStaff].flatMap((u) => [
      `rl:global:${u.id}`,
      `rl:upload:${u.id}`,
    ]);
    await valkey.del(...keys);
  }

  /** Bob's avatar in the server, through the whole path: ask, upload, confirm. */
  async function bobAvatar(): Promise<string> {
    const asked = await as(bob)<{ uploadUrl: string; key: string }>(
      'POST',
      `/api/v1/guilds/${server}/members/@me/avatar`,
      { format: 'png', size: PNG.length },
    );
    expect(asked.status).toBe(200);
    const put = await fetch(asked.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array(PNG),
    });
    expect(put.ok).toBe(true);
    const confirmed = await as(bob)<GuildMember>(
      'PUT',
      `/api/v1/guilds/${server}/members/@me/avatar`,
      { key: asked.body.key },
    );
    expect(confirmed.status).toBe(200);
    return confirmed.body.avatarUrl ?? '';
  }

  beforeAll(async () => {
    [ana, bob, moderator, otherStaff] = await Promise.all([
      createUser(),
      createUser(),
      staffMember('moderator'),
      staffMember('moderator'),
    ]);
    const guild = await as(ana)<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Gardeners' },
    );
    server = guild.body.id;
    const general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await as(ana)<{ code: string }>(
      'POST',
      `/api/v1/channels/${general}/invites`,
      {},
    );
    expect((await as(bob)('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    await listener.subscribe(`guild:${server}`);
    listener.on('message', (channel: string, message: string) => {
      const parsed = JSON.parse(message) as { event?: string; data?: unknown };
      events.push({ channel, event: parsed.event, data: parsed.data });
    });
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('pronouns and links (P2, P5)', () => {
    beforeAll(async () => {
      await db
        .update(schema.users)
        .set({
          pronouns: 'she/her',
          profileLinks: [{ url: 'https://scam.example/free', label: 'Free stuff' }],
        })
        .where(eq(schema.users.id, BigInt(bob.id)));
    });

    it('only the staff, and never about the staff', async () => {
      const asAna = as(ana, ADMIN);
      for (const piece of ['pronouns', 'links']) {
        const answer = await asAna(
          'POST',
          `/api/admin/v1/users/${bob.id}/${piece}/remove`,
          decision(),
        );
        expect(answer.status, piece).toBe(403);
        expect(answer.body.code, piece).toBe(ErrorCode.NOT_STAFF);
      }
      const onStaff = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/users/${otherStaff.id}/pronouns/remove`,
        decision(),
      );
      expect(onStaff.status).toBe(403);
    });

    it('the person’s page in the panel shows them', async () => {
      const page = await as(moderator, ADMIN)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${bob.id}`,
      );
      expect(page.body).toMatchObject({
        pronouns: 'she/her',
        profileLinks: [{ url: 'https://scam.example/free', label: 'Free stuff' }],
      });
    });

    it('removes the pronouns: a decision with its notice, `bio_remove` with the piece', async () => {
      const removed = await as(moderator, ADMIN)<{ decision: string }>(
        'POST',
        `/api/admin/v1/users/${bob.id}/pronouns/remove`,
        decision('offensive_name'),
      );
      expect(removed.status).toBe(201);
      const [user] = await db
        .select({ pronouns: schema.users.pronouns })
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(bob.id)))
        .limit(1);
      expect(user?.pronouns).toBeNull();
      expect((await noticeOf(removed.body.decision))?.title).toBe('We’ve removed your pronouns');
      const log = await lastLog(bob.id);
      expect(log).toMatchObject({ action: 'bio_remove', staffId: BigInt(moderator.id) });
      expect(log?.details).toMatchObject({
        piece: 'pronouns',
        before: 'she/her',
        decision: removed.body.decision,
      });
      // Nothing left: nothing decided.
      const again = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/users/${bob.id}/pronouns/remove`,
        decision(),
      );
      expect(again.status).toBe(204);
    });

    it('removes the links', async () => {
      const removed = await as(moderator, ADMIN)<{ decision: string }>(
        'POST',
        `/api/admin/v1/users/${bob.id}/links/remove`,
        decision('scam'),
      );
      expect(removed.status).toBe(201);
      const [user] = await db
        .select({ links: schema.users.profileLinks })
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(bob.id)))
        .limit(1);
      expect(user?.links).toBeNull();
      expect((await noticeOf(removed.body.decision))?.title).toBe(
        'We’ve removed the links from your profile',
      );
      expect((await lastLog(bob.id))?.details).toMatchObject({ piece: 'links' });
    });
  });

  describe('the profile in one server (P3)', () => {
    it('removes the avatar there: storage, the notice with the server, the log, the event', async () => {
      const url = await bobAvatar();
      expect((await fetch(url)).ok).toBe(true);
      // The panel lists it on the person's page.
      const page = await as(moderator, ADMIN)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${bob.id}`,
      );
      expect(page.body.guildProfiles).toEqual([
        { guildId: server, guildName: 'Gardeners', avatarUrl: url, bannerUrl: null, bio: null },
      ]);

      // Only the staff.
      const notStaff = await as(ana, ADMIN)(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${bob.id}/avatar/remove`,
        decision(),
      );
      expect(notStaff.status).toBe(403);

      events.length = 0;
      const removed = await as(moderator, ADMIN)<{ decision: string }>(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${bob.id}/avatar/remove`,
        decision('hate_speech'),
      );
      expect(removed.status).toBe(201);
      expect((await memberRow(server, bob.id))?.avatarUrl).toBeNull();
      expect((await fetch(url)).ok).toBe(false);
      expect((await noticeOf(removed.body.decision))?.title).toBe(
        'We’ve removed your avatar in Gardeners',
      );
      const log = await lastLog(bob.id);
      expect(log?.action).toBe('avatar_remove');
      expect(log?.details).toMatchObject({
        guild: server,
        guildName: 'Gardeners',
        before: url,
        deletedFromStorage: true,
      });
      // The person's bell has the decision.
      const [bell] = await db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, BigInt(bob.id)),
            eq(schema.notifications.type, 'decision'),
          ),
        )
        .orderBy(desc(schema.notifications.id))
        .limit(1);
      expect(bell?.sanctionId).toBe(BigInt(removed.body.decision));
      // The server sees it go.
      const until = Date.now() + 3000;
      while (
        !events.some(
          (e) =>
            e.event === 'GUILD_MEMBER_UPDATE' &&
            (e.data as GuildMember).user.id === bob.id &&
            (e.data as GuildMember).avatarUrl === null,
        ) &&
        Date.now() < until
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(events.some((e) => e.event === 'GUILD_MEMBER_UPDATE')).toBe(true);
    });

    it('a restricted image without the evidence bucket isn’t removed (503)', async () => {
      const url = await bobAvatar();
      const attempt = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${bob.id}/avatar/remove`,
        decision('child_sexual_content', { evidenceConfirmed: true, authorityNotice: 'sent' }),
      );
      // This environment has no R2_EVIDENCE_BUCKET: the copy can't be made, so nothing is touched.
      expect(attempt.status).toBe(503);
      expect(attempt.body.code).toBe(ErrorCode.EVIDENCE_STORAGE_UNAVAILABLE);
      expect((await memberRow(server, bob.id))?.avatarUrl).toBe(url);
      // Cleaned by Bob himself.
      expect((await as(bob)('DELETE', `/api/v1/guilds/${server}/members/@me/avatar`)).status).toBe(
        200,
      );
    });

    it('removes the bio there; outside the server, 404; nothing there, 204', async () => {
      expect(
        (
          await as(bob)('PATCH', `/api/v1/guilds/${server}/members/@me/profile`, {
            bio: 'Buy followers at scam.example',
          })
        ).status,
      ).toBe(200);
      const removed = await as(moderator, ADMIN)<{ decision: string }>(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${bob.id}/bio/remove`,
        decision(),
      );
      expect(removed.status).toBe(201);
      expect((await memberRow(server, bob.id))?.bio).toBeNull();
      expect((await noticeOf(removed.body.decision))?.title).toBe(
        'We’ve removed your bio in Gardeners',
      );
      expect((await lastLog(bob.id))?.action).toBe('bio_remove');

      const none = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${bob.id}/banner/remove`,
        decision(),
      );
      expect(none.status).toBe(204);
      const outside = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${moderator.id}/bio/remove`,
        decision(),
      );
      expect(outside.status).toBe(403);
      const stranger = await createUser();
      const notIn = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/guilds/${server}/members/${stranger.id}/bio/remove`,
        decision(),
      );
      expect(notIn.status).toBe(404);
      expect(notIn.body.code).toBe(ErrorCode.UNKNOWN_GUILD);
    });

    it('the preview names the server', async () => {
      const preview = await as(moderator, ADMIN)<DecisionNoticeContent & { title: string }>(
        'POST',
        '/api/admin/v1/sanctions/preview',
        {
          type: 'content_removal',
          reasonCode: 'spam',
          userId: bob.id,
          guildId: server,
          piece: 'member_banner',
        },
      );
      expect(preview.status).toBe(200);
      expect(JSON.stringify(preview.body)).toContain('We’ve removed your banner in Gardeners');
    });
  });
});
