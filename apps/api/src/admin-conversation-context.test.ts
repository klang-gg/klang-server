import { and, desc, eq, schema } from '@klang/db';
import { ErrorCode, type AdminChannel, type PublicUser } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The conversation with context in the admin panel (docs/09, staff panel): what a conversation is
 * (`GET /channels/:id`, metadata only, no investigation) and closing one's own investigation
 * before it expires (`POST /channels/:id/investigation/close`).
 *
 * Who can (staff with 2FA; nobody else), what is seen of a DM and of a server channel, that
 * viewing it and closing it go into the staff audit log, and that after closing it one has to
 * open another to read again.
 *
 * Needs the infrastructure and the API running. Staff membership is given in the database,
 * with 2FA flagged, as in public-content-moderation.test.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PANEL = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface WithError {
  readonly code?: number;
}

async function createUser(name: string): Promise<User> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `c${suffix}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await claim.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

function as(user: User | null, origin: { origin: string } = PANEL) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in public-content-moderation.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
        'content-type': 'application/json',
        ...(user ? { cookie: user.cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function staffMember(name: string, with2fa = true): Promise<User> {
  const person = await createUser(name);
  await db.insert(schema.staffMembers).values({ userId: BigInt(person.id), role: 'moderator' });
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

/** The staff audit log rows for that action, by that member, on that channel. */
async function auditEntries(
  staffId: string,
  action: 'channel_view' | 'investigation_close' | 'investigation_open',
  id: string,
) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.staffId, BigInt(staffId)),
        eq(schema.staffAuditLogs.action, action),
        eq(schema.staffAuditLogs.targetId, BigInt(id)),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(10);
}

describe('the conversation with context in the admin panel', () => {
  let ana: User;
  let beto: User;
  let moderator: User;
  let other: User;
  let dm: string;
  let guildChannel: string;
  let guild: string;

  beforeAll(async () => {
    [ana, beto, moderator, other] = await Promise.all([
      createUser('Ana'),
      createUser('Beto'),
      staffMember('Moderadora'),
      staffMember('Otro moderador'),
    ]);
    const byAna = as(ana, WEB);
    const byBeto = as(beto, WEB);
    await byAna('POST', '/api/v1/users/@me/relationships', { username: beto.username });
    await byBeto('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const opened = await byAna<{ channelId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [beto.id],
    });
    dm = opened.body.channelId;
    await byBeto('POST', `/api/v1/channels/${dm}/messages`, { content: 'hola', nonce: 'hola' });

    const created = await byAna<{ id: string; channels: { id: string; name: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'El de Ana' },
    );
    guild = created.body.id;
    guildChannel = created.body.channels[0]?.id ?? '';
  });

  afterAll(async () => {
    await sql.end();
    valkey.disconnect();
  });

  describe('who can', () => {
    it('without a session, 401; without being staff or without 2FA, 403', async () => {
      const noSession = await as(null)('GET', `/api/admin/v1/channels/${dm}`);
      expect(noSession.status).toBe(401);
      const noSessionClose = await as(null)(
        'POST',
        `/api/admin/v1/channels/${dm}/investigation/close`,
      );
      expect(noSessionClose.status).toBe(401);

      const outsider = await as(ana)('GET', `/api/admin/v1/channels/${dm}`);
      expect(outsider.status).toBe(403);
      expect(outsider.body.code).toBe(ErrorCode.NOT_STAFF);
      const outsiderClose = await as(ana)(
        'POST',
        `/api/admin/v1/channels/${dm}/investigation/close`,
      );
      expect(outsiderClose.status).toBe(403);
      expect(outsiderClose.body.code).toBe(ErrorCode.NOT_STAFF);

      const no2fa = await staffMember('Sin la 2FA', false);
      const unverified = await as(no2fa)('GET', `/api/admin/v1/channels/${dm}`);
      expect(unverified.status).toBe(403);
      expect(unverified.body.code).toBe(ErrorCode.TWO_FACTOR_REQUIRED);
    });

    it('a channel that does not exist, 404', async () => {
      const view = await as(moderator)('GET', '/api/admin/v1/channels/1');
      expect(view.status).toBe(404);
      expect(view.body.code).toBe(ErrorCode.UNKNOWN_CHANNEL);
      const close = await as(moderator)('POST', '/api/admin/v1/channels/1/investigation/close');
      expect(close.status).toBe(404);
      expect(close.body.code).toBe(ErrorCode.UNKNOWN_CHANNEL);
      // What can't be an id is nobody's (0.0.32, staff-ids.ts): the same 404, not a 400.
      const bad = await as(moderator)('GET', '/api/admin/v1/channels/no-es-un-id');
      expect(bad.status).toBe(404);
      expect(bad.body.code).toBe(ErrorCode.UNKNOWN_CHANNEL);
    });
  });

  describe('what it is', () => {
    it('a DM: the type and who is in it, with no investigation and into the audit log', async () => {
      const view = await as(moderator)<AdminChannel>('GET', `/api/admin/v1/channels/${dm}`);
      expect(view.status).toBe(200);
      expect(view.body.type).toBe('dm');
      expect(view.body.name).toBeNull();
      expect(view.body.server).toBeNull();
      expect(view.body.participants.map((p) => p.id).sort()).toEqual([ana.id, beto.id].sort());
      expect(view.body.participants.find((p) => p.id === beto.id)?.displayName).toBe('Beto');
      expect(view.body.lastMessageAt).not.toBeNull();
      // Metadata only: nothing of the content.
      expect(JSON.stringify(view.body)).not.toContain('hola');
      expect(await auditEntries(moderator.id, 'channel_view', dm)).toHaveLength(1);
    });

    it('a server channel: the server and the channel, without listing its members', async () => {
      const view = await as(moderator)<AdminChannel>(
        'GET',
        `/api/admin/v1/channels/${guildChannel}`,
      );
      expect(view.status).toBe(200);
      expect(view.body.type).toBe('server');
      expect(view.body.server).toMatchObject({ id: guild, name: 'El de Ana' });
      expect(view.body.name).toBeTruthy();
      expect(view.body.participants).toEqual([]);
    });
  });

  describe('closing the investigation', () => {
    it('ends it right away, goes into the audit log and another has to be opened again', async () => {
      const byModerator = as(moderator);
      const open = await byModerator('POST', '/api/admin/v1/investigations', {
        channelId: dm,
        reason: 'Revisar lo que se reportó en este DM',
      });
      expect(open.status).toBe(201);
      // Another staff member's investigation on the same DM is not touched.
      await as(other)('POST', '/api/admin/v1/investigations', {
        channelId: dm,
        reason: 'Otra investigación, de otra persona',
      });
      expect((await byModerator('GET', `/api/admin/v1/channels/${dm}/messages`)).status).toBe(200);

      const close = await byModerator('POST', `/api/admin/v1/channels/${dm}/investigation/close`);
      expect(close.status).toBe(204);
      const read = await byModerator('GET', `/api/admin/v1/channels/${dm}/messages`);
      expect(read.status).toBe(403);
      expect(read.body.code).toBe(ErrorCode.NEEDS_INVESTIGATION);
      // From 0.0.22 an investigation may be on an account: its `channelId` is then null.
      const openOnes = await byModerator<{ channelId: string | null }[]>(
        'GET',
        '/api/admin/v1/investigations',
      );
      expect(openOnes.body.some((i) => i.channelId === dm)).toBe(false);

      const [row] = await auditEntries(moderator.id, 'investigation_close', dm);
      expect(row?.targetType).toBe('channel');
      expect(row?.details).toMatchObject({ investigations: [expect.any(String)] });

      // The other one's is still open.
      expect((await as(other)('GET', `/api/admin/v1/channels/${dm}/messages`)).status).toBe(200);
    });

    it('with none open, 204 without logging anything', async () => {
      const before = await auditEntries(moderator.id, 'investigation_close', dm);
      const close = await as(moderator)('POST', `/api/admin/v1/channels/${dm}/investigation/close`);
      expect(close.status).toBe(204);
      expect(await auditEntries(moderator.id, 'investigation_close', dm)).toHaveLength(
        before.length,
      );
    });
  });

  describe('an investigation on an account (0.0.22)', () => {
    it('is one of the two, opens no conversation, and lists with its account', async () => {
      const byModerator = as(moderator);
      // Both, or neither: 400.
      expect(
        (
          await byModerator('POST', '/api/admin/v1/investigations', {
            channelId: dm,
            userId: beto.id,
            reason: 'Revisar sus relaciones y su DM',
          })
        ).status,
      ).toBe(400);
      expect(
        (await byModerator('POST', '/api/admin/v1/investigations', { reason: 'Sin objetivo nada' }))
          .status,
      ).toBe(400);
      // An account that doesn't exist: 404.
      const missing = await byModerator('POST', '/api/admin/v1/investigations', {
        userId: '1',
        reason: 'Una cuenta que no existe',
      });
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe(ErrorCode.UNKNOWN_USER);

      const open = await byModerator<{ channelId: string | null; userId: string | null }>(
        'POST',
        '/api/admin/v1/investigations',
        { userId: beto.id, reason: 'Revisar sus relaciones por spam' },
      );
      expect(open.status).toBe(201);
      expect(open.body).toMatchObject({ channelId: null, userId: beto.id });
      const listed = await byModerator<{ channelId: string | null; userId?: string | null }[]>(
        'GET',
        '/api/admin/v1/investigations',
      );
      expect(listed.body).toContainEqual(
        expect.objectContaining({ channelId: null, userId: beto.id }),
      );
      // It doesn't open the content of his conversations: that needs its own investigation.
      const read = await byModerator('GET', `/api/admin/v1/channels/${dm}/messages`);
      expect(read.status).toBe(403);
      const [row] = await auditEntries(moderator.id, 'investigation_open', beto.id);
      expect(row?.targetType).toBe('user');
      expect(row?.details).toMatchObject({ user: beto.id });
    });
  });
});
