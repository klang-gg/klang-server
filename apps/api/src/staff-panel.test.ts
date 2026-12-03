import { and, desc, eq, schema } from '@klang/db';
import { ErrorCode, generate, type AdminReport, type AdminUserDetail } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';

/**
 * The 0.0.22 staff panel besides deciding (docs/09, the panel in 0.0.22; docs/02): closing a
 * report with its outcome and duplicates, a report's legal hold, internal notes, an account's
 * relationships, the accounts that share an IP or a device, closing an account's sessions,
 * the staff's join pause, the audit log with its filters and tabs, and the global banner.
 *
 * Against the real API (the one in `.env`), with staff granted in the database with 2FA and
 * a session that passed it, as in public-content-moderation.test.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface WithError {
  readonly code?: number;
}

interface Event {
  readonly channel: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

type StaffAction = (typeof schema.staffAction.enumValues)[number];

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
      username: `p${suffix}`,
      displayName: 'Person',
      email: `p${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

function as(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response, as in cobro.test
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

const panel = (user: User) => as(user, ADMIN);

async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

/** The staff log rows of one action on one target, newest first. */
async function logEntries(action: StaffAction, targetId: string) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.action, action),
        eq(schema.staffAuditLogs.targetId, BigInt(targetId)),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(10);
}

async function reportAbout(reporter: User, userId: string, reason = 'spam'): Promise<string> {
  const created = await as(reporter)<{ id: string }>('POST', '/api/v1/reports', {
    targetType: 'user',
    userId,
    reason,
    comment: 'Testing the panel',
  });
  if (created.status !== 201) {
    throw new Error(`Could not report (HTTP ${String(created.status)}).`);
  }
  return created.body.id;
}

async function reportRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.reports)
    .where(eq(schema.reports.id, BigInt(id)))
    .limit(1);
  if (!row) throw new Error('No such report');
  return row;
}

/** The bell's `report_update` of a report, if any. */
async function reportNotification(reporter: User, reportId: string) {
  const [row] = await db
    .select()
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, BigInt(reporter.id)),
        eq(schema.notifications.reportId, BigInt(reportId)),
        eq(schema.notifications.type, 'report_update'),
      ),
    )
    .orderBy(desc(schema.notifications.id))
    .limit(1);
  return row;
}

/** A decision row to hang things on (no FK: it's only for notes and appeals). */
async function insertWarning(userId: string, staffId: string): Promise<bigint> {
  const id = generate();
  await db.insert(schema.platformSanctions).values({
    id,
    userId: BigInt(userId),
    type: 'warning',
    reason: '',
    createdBy: BigInt(staffId),
  });
  return id;
}

describe('the 0.0.22 staff panel', () => {
  let admin: User;
  let moderator: User;
  let otherModerator: User;
  let nobody: User;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: Event[] = [];

  async function listen(...channels: string[]): Promise<void> {
    await listener.subscribe(...channels);
  }

  async function waitFor(match: (event: Event) => boolean, ms = 5000): Promise<Event> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = events.find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error('The event did not arrive.');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  beforeAll(async () => {
    listener.on('message', (channel: string, raw: string) => {
      const parsed = JSON.parse(raw) as { event: string; data: Record<string, unknown> };
      events.push({ channel, event: parsed.event, data: parsed.data });
    });
    [admin, moderator, otherModerator, nobody] = await Promise.all([
      staffMember('admin'),
      staffMember('moderator'),
      staffMember('moderator'),
      createUser(),
    ]);
  }, 60_000);

  afterAll(async () => {
    await listener.quit();
  });

  describe('closing a report with its outcome', () => {
    it('derives the status from the outcome and tells the reporter the outcome and comment', async () => {
      const reporter = await createUser();
      const target = await createUser();
      const id = await reportAbout(reporter, target.id);

      expect(
        (
          await as(nobody, ADMIN)('POST', `/api/admin/v1/reports/${id}/resolve`, {
            outcome: 'no_violation',
            resolution: 'Nothing here',
          })
        ).status,
      ).toBe(403);

      const closed = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        outcome: 'no_violation',
        publicComment: 'Thanks for telling us',
        resolution: 'Looked at the profile: nothing wrong',
      });
      expect(closed.status).toBe(204);
      const row = await reportRow(id);
      expect(row.status).toBe('dismissed');
      expect(row.outcome).toBe('no_violation');
      expect(row.publicComment).toBe('Thanks for telling us');
      expect(row.resolution).toBe('Looked at the profile: nothing wrong');

      const bell = await reportNotification(reporter, id);
      expect(bell?.data).toMatchObject({
        status: 'dismissed',
        outcome: 'no_violation',
        comment: 'Thanks for telling us',
      });
      const [logged] = await logEntries('report_dismiss', id);
      expect(logged?.details).toMatchObject({ outcome: 'no_violation', duplicateOf: null });

      const detail = await panel(moderator)<AdminReport>('GET', `/api/admin/v1/reports/${id}`);
      expect(detail.body.outcome).toBe('no_violation');
      expect(detail.body.publicComment).toBe('Thanks for telling us');
      expect(detail.body.duplicateOf).toBeNull();
      expect(detail.body.legalHold).toBeNull();
    }, 60_000);

    it('an action outcome resolves it, and an appeal outcome is only for appeals', async () => {
      const reporter = await createUser();
      const target = await createUser();
      const id = await reportAbout(reporter, target.id);

      const upheld = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        outcome: 'decision_upheld',
        resolution: 'Not an appeal',
      });
      expect(upheld.status).toBe(400);
      expect(upheld.body.code).toBe(ErrorCode.INVALID_BODY);

      const removed = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        outcome: 'content_removed',
        resolution: 'Removed the bio',
      });
      expect(removed.status).toBe(204);
      expect((await reportRow(id)).status).toBe('resolved');
    }, 60_000);

    it('an appeal ends upheld or reversed, never with an action outcome', async () => {
      const appellant = await createUser();
      const decision = await insertWarning(appellant.id, admin.id);
      const appealId = generate();
      await db.insert(schema.reports).values({
        id: appealId,
        reporterId: BigInt(appellant.id),
        targetType: 'appeal',
        targetUserId: BigInt(appellant.id),
        sanctionId: decision,
        reason: 'other',
        comment: 'I did nothing wrong, please look again',
        priority: 2,
      });
      const id = appealId.toString();

      const wrong = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        outcome: 'warning',
        resolution: 'Not for an appeal',
      });
      expect(wrong.status).toBe(400);

      const reversed = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        outcome: 'decision_reversed',
        resolution: 'They were right',
      });
      expect(reversed.status).toBe(204);
      const row = await reportRow(id);
      expect(row.status).toBe('resolved');
      expect(row.outcome).toBe('decision_reversed');
      expect((await reportNotification(appellant, id))?.data).toMatchObject({
        appeal: true,
        outcome: 'decision_reversed',
      });
    }, 60_000);

    it('a panel before 0.0.22 still closes with `status`', async () => {
      const reporter = await createUser();
      const target = await createUser();
      const id = await reportAbout(reporter, target.id);
      const closed = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
        status: 'resolved',
        resolution: 'Handled the old way',
      });
      expect(closed.status).toBe(204);
      const row = await reportRow(id);
      expect(row.status).toBe('resolved');
      expect(row.outcome).toBe('other_action');
    }, 60_000);
  });

  describe('duplicates', () => {
    it('wait for their original out of the queue, close with it and get its outcome', async () => {
      const target = await createUser();
      const reporters = await Promise.all([createUser(), createUser(), createUser(), createUser()]);
      const [first, second, third, late] = reporters;
      const original = await reportAbout(first, target.id, 'child_safety');
      const duplicate = await reportAbout(second, target.id, 'child_safety');
      const ofDuplicate = await reportAbout(third, target.id, 'child_safety');

      // Itself, or without saying of which: no.
      const itself = await panel(moderator)('POST', `/api/admin/v1/reports/${duplicate}/resolve`, {
        outcome: 'duplicate',
        duplicateOf: duplicate,
        resolution: 'Same as itself',
      });
      expect(itself.status).toBe(400);
      const noOriginal = await panel(moderator)(
        'POST',
        `/api/admin/v1/reports/${duplicate}/resolve`,
        { outcome: 'duplicate', resolution: 'Of nothing' },
      );
      expect(noOriginal.status).toBe(400);

      const marked = await panel(moderator)('POST', `/api/admin/v1/reports/${duplicate}/resolve`, {
        outcome: 'duplicate',
        duplicateOf: original,
        resolution: 'Same as the first one',
      });
      expect(marked.status).toBe(204);
      let row = await reportRow(duplicate);
      expect(row.status).toBe('open');
      expect(row.outcome).toBe('duplicate');
      expect(row.duplicateOf?.toString()).toBe(original);
      // Nobody is told yet: it's still open.
      expect(await reportNotification(second, duplicate)).toBeUndefined();

      // A duplicate of the duplicate points at the original.
      expect(
        (
          await panel(moderator)('POST', `/api/admin/v1/reports/${ofDuplicate}/resolve`, {
            outcome: 'duplicate',
            duplicateOf: duplicate,
            resolution: 'Same again',
          })
        ).status,
      ).toBe(204);
      expect((await reportRow(ofDuplicate)).duplicateOf?.toString()).toBe(original);

      // The queue leaves them out (the original stays, if it fits in the 200).
      const queue = await panel(moderator)<{ items: { id: string }[]; total?: number }>(
        'GET',
        '/api/admin/v1/reports?status=open',
      );
      expect(queue.status).toBe(200);
      const ids = queue.body.items.map((item) => item.id);
      expect(ids).not.toContain(duplicate);
      expect(ids).not.toContain(ofDuplicate);
      if ((queue.body.total ?? 0) < 200) expect(ids).toContain(original);

      const detail = await panel(moderator)<AdminReport>(
        'GET',
        `/api/admin/v1/reports/${duplicate}`,
      );
      expect(detail.body.outcome).toBe('duplicate');
      expect(detail.body.duplicateOf).toBe(original);

      // Closing the original closes both, and their reporters learn its outcome.
      expect(
        (
          await panel(moderator)('POST', `/api/admin/v1/reports/${original}/resolve`, {
            outcome: 'content_removed',
            publicComment: 'We removed it',
            resolution: 'Removed the content',
          })
        ).status,
      ).toBe(204);
      for (const [reporter, id] of [
        [second, duplicate],
        [third, ofDuplicate],
      ] as const) {
        row = await reportRow(id);
        expect(row.status).toBe('resolved');
        expect(row.outcome).toBe('duplicate');
        expect(row.resolvedAt).not.toBeNull();
        expect((await reportNotification(reporter, id))?.data).toMatchObject({
          status: 'resolved',
          outcome: 'content_removed',
          comment: 'We removed it',
        });
      }
      const [logged] = await logEntries('report_resolve', original);
      expect(logged?.details).toMatchObject({ outcome: 'content_removed', duplicatesClosed: 2 });

      // A duplicate of a closed original takes its result right away.
      const afterwards = await reportAbout(late, target.id, 'child_safety');
      expect(
        (
          await panel(moderator)('POST', `/api/admin/v1/reports/${afterwards}/resolve`, {
            outcome: 'duplicate',
            duplicateOf: original,
            resolution: 'Already handled',
          })
        ).status,
      ).toBe(204);
      row = await reportRow(afterwards);
      expect(row.status).toBe('resolved');
      expect((await reportNotification(late, afterwards))?.data).toMatchObject({
        outcome: 'content_removed',
        comment: 'We removed it',
      });
    }, 90_000);

    it('only of the same kind: an appeal of an appeal, a report of a report', async () => {
      const appellant = await createUser();
      const appealId = generate();
      await db.insert(schema.reports).values({
        id: appealId,
        reporterId: BigInt(appellant.id),
        targetType: 'appeal',
        targetUserId: BigInt(appellant.id),
        sanctionId: await insertWarning(appellant.id, admin.id),
        reason: 'other',
        comment: 'Please look at this decision again',
        priority: 2,
      });
      const report = await reportAbout(await createUser(), appellant.id);
      const cross = [
        [appealId.toString(), report],
        [report, appealId.toString()],
      ] as const;
      for (const [id, original] of cross) {
        const marked = await panel(moderator)('POST', `/api/admin/v1/reports/${id}/resolve`, {
          outcome: 'duplicate',
          duplicateOf: original,
          resolution: 'Not the same kind',
        });
        expect(marked.status).toBe(400);
        expect(marked.body.code).toBe(ErrorCode.INVALID_BODY);
        expect((await reportRow(id)).status).toBe('open');
      }
    }, 60_000);
  });

  describe("a report's legal hold", () => {
    it('only admins put and lift it, with a reason, to the log', async () => {
      const reporter = await createUser();
      const target = await createUser();
      const id = await reportAbout(reporter, target.id);
      const until = new Date(Date.now() + 30 * 86_400_000).toISOString();

      const byModerator = await panel(moderator)('PUT', `/api/admin/v1/reports/${id}/legal-hold`, {
        until,
        reason: 'A court order',
      });
      expect(byModerator.status).toBe(403);
      expect(byModerator.body.code).toBe(ErrorCode.NOT_STAFF);

      const tooFar = await panel(admin)('PUT', `/api/admin/v1/reports/${id}/legal-hold`, {
        until: new Date(Date.now() + 6 * 365 * 86_400_000).toISOString(),
        reason: 'A court order',
      });
      expect(tooFar.status).toBe(400);
      const past = await panel(admin)('PUT', `/api/admin/v1/reports/${id}/legal-hold`, {
        until: new Date(Date.now() - 86_400_000).toISOString(),
        reason: 'A court order',
      });
      expect(past.status).toBe(400);
      const garbage = await panel(admin)('PUT', `/api/admin/v1/reports/${id}/legal-hold`, {
        until: 'tomorrow',
        reason: 'A court order',
      });
      expect(garbage.status).toBe(400);

      const held = await panel(admin)('PUT', `/api/admin/v1/reports/${id}/legal-hold`, {
        until,
        reason: 'A court order',
      });
      expect(held.status).toBe(204);
      const detail = await panel(moderator)<AdminReport>('GET', `/api/admin/v1/reports/${id}`);
      expect(detail.body.legalHold?.until).toBe(until);
      expect(detail.body.legalHold?.reason).toBe('A court order');
      expect(detail.body.legalHold?.by?.id).toBe(admin.id);
      const [logged] = await logEntries('report_legal_hold', id);
      expect(logged?.reason).toBe('A court order');
      expect(logged?.staffId.toString()).toBe(admin.id);

      expect(
        (
          await panel(moderator)('DELETE', `/api/admin/v1/reports/${id}/legal-hold`, {
            reason: 'x y z',
          })
        ).status,
      ).toBe(403);
      const lifted = await panel(admin)('DELETE', `/api/admin/v1/reports/${id}/legal-hold`, {
        reason: 'The order ended',
      });
      expect(lifted.status).toBe(204);
      const row = await reportRow(id);
      expect(row.legalHoldUntil).toBeNull();
      expect(row.legalHoldReason).toBeNull();
      const [liftLog] = await logEntries('report_legal_hold_lift', id);
      expect(liftLog?.reason).toBe('The order ended');

      const missing = await panel(admin)(
        'PUT',
        `/api/admin/v1/reports/${generate().toString()}/legal-hold`,
        {
          until,
          reason: 'A court order',
        },
      );
      expect(missing.status).toBe(404);
    }, 60_000);
  });

  describe('internal notes', () => {
    it('are appended to a report or a decision, logged without their body', async () => {
      const reporter = await createUser();
      const target = await createUser();
      const reportId = await reportAbout(reporter, target.id);
      const body = `Looked into it ${Math.random().toString(36).slice(2)}`;

      expect(
        (
          await as(nobody, ADMIN)('POST', '/api/admin/v1/notes', {
            targetType: 'report',
            targetId: reportId,
            body,
          })
        ).status,
      ).toBe(403);

      const created = await panel(moderator)<{ id: string; body: string; expiresAt: string }>(
        'POST',
        '/api/admin/v1/notes',
        { targetType: 'report', targetId: reportId, body },
      );
      expect(created.status).toBe(201);
      expect(created.body.body).toBe(body);
      expect(Date.parse(created.body.expiresAt)).toBeGreaterThan(Date.now() + 360 * 86_400_000);

      const list = await panel(otherModerator)<{
        items: { id: string; body: string; staff: { id: string } | null }[];
      }>('GET', `/api/admin/v1/notes?targetType=report&targetId=${reportId}`);
      expect(list.status).toBe(200);
      expect(list.body.items).toContainEqual(
        expect.objectContaining({
          id: created.body.id,
          body,
          staff: expect.objectContaining({ id: moderator.id }) as unknown,
        }),
      );

      const [logged] = await logEntries('staff_note_create', reportId);
      expect(logged?.targetType).toBe('report');
      expect(JSON.stringify(logged?.details)).not.toContain(body);
      expect(logged?.reason).toBeNull();

      const decision = await insertWarning(target.id, admin.id);
      const onDecision = await panel(moderator)('POST', '/api/admin/v1/notes', {
        targetType: 'decision',
        targetId: decision.toString(),
        body: 'About this decision',
      });
      expect(onDecision.status).toBe(201);

      const unknown = await panel(moderator)('POST', '/api/admin/v1/notes', {
        targetType: 'report',
        targetId: generate().toString(),
        body: 'Nowhere',
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe(ErrorCode.UNKNOWN_REPORT);
      expect(
        (
          await panel(moderator)(
            'GET',
            `/api/admin/v1/notes?targetType=decision&targetId=${generate().toString()}`,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await panel(moderator)('POST', '/api/admin/v1/notes', {
            targetType: 'report',
            targetId: reportId,
            body: '',
          })
        ).status,
      ).toBe(400);
    }, 60_000);

    it('can’t be changed nor deleted while alive; once expired, they can be deleted', async () => {
      const [note] = await db
        .select()
        .from(schema.staffNotes)
        .orderBy(desc(schema.staffNotes.id))
        .limit(1);
      if (!note) throw new Error('No note');
      await expect(
        db
          .update(schema.staffNotes)
          .set({ body: 'Rewritten' })
          .where(eq(schema.staffNotes.id, note.id)),
      ).rejects.toThrow();
      await expect(
        db.delete(schema.staffNotes).where(eq(schema.staffNotes.id, note.id)),
      ).rejects.toThrow();

      const expiredId = generate();
      const createdAt = new Date(Date.now() - 400 * 86_400_000);
      await db.insert(schema.staffNotes).values({
        id: expiredId,
        staffId: BigInt(admin.id),
        targetType: 'report',
        targetId: generate(),
        body: 'An old one',
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 360 * 86_400_000),
      });
      const deleted = await db
        .delete(schema.staffNotes)
        .where(eq(schema.staffNotes.id, expiredId))
        .returning({ id: schema.staffNotes.id });
      expect(deleted).toHaveLength(1);
    }, 30_000);
  });

  describe("an account's relationships", () => {
    let ana: User;
    let friend: User;
    let incoming: User;
    let outgoing: User;
    let blocked: User;
    let blocker: User;

    beforeAll(async () => {
      [ana, friend, incoming, outgoing, blocked, blocker] = await Promise.all([
        createUser(),
        createUser(),
        createUser(),
        createUser(),
        createUser(),
        createUser(),
      ]);
      const ok = (status: number) => {
        if (status >= 300) throw new Error(`Relationship setup failed (HTTP ${String(status)}).`);
      };
      ok(
        (await as(friend)('POST', '/api/v1/users/@me/relationships', { username: ana.username }))
          .status,
      );
      ok(
        (await as(ana)('PUT', `/api/v1/users/@me/relationships/${friend.id}`, { type: 'friend' }))
          .status,
      );
      ok(
        (await as(incoming)('POST', '/api/v1/users/@me/relationships', { username: ana.username }))
          .status,
      );
      ok(
        (await as(ana)('POST', '/api/v1/users/@me/relationships', { username: outgoing.username }))
          .status,
      );
      ok(
        (await as(ana)('PUT', `/api/v1/users/@me/relationships/${blocked.id}`, { type: 'blocked' }))
          .status,
      );
      ok(
        (await as(blocker)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'blocked' }))
          .status,
      );
      await listen(`user:${ana.id}`, `user:${incoming.id}`, `user:${friend.id}`);
    }, 90_000);

    it('the counts are for the whole staff, with "blocked by N"', async () => {
      const page = await panel(moderator)<AdminUserDetail>('GET', `/api/admin/v1/users/${ana.id}`);
      expect(page.status).toBe(200);
      expect(page.body.relationshipCounts).toEqual({
        friends: 1,
        incoming: 1,
        outgoing: 1,
        blocked: 1,
        blockedBy: 1,
      });
      expect(page.body.openReportId).toBeNull();
    }, 30_000);

    it('the named list only opens with an open report or an own investigation', async () => {
      const closed = await panel(moderator)(
        'GET',
        `/api/admin/v1/users/${ana.id}/relationships?type=friend`,
      );
      expect(closed.status).toBe(403);
      expect(closed.body.code).toBe(ErrorCode.NEEDS_INVESTIGATION);

      // An investigation on the account opens it, only for whoever opened it.
      const opened = await panel(moderator)<{ userId: string | null; channelId: string | null }>(
        'POST',
        '/api/admin/v1/investigations',
        { userId: ana.id, reason: 'Checking who they spam' },
      );
      expect(opened.status).toBe(201);
      expect(opened.body.userId).toBe(ana.id);
      expect(opened.body.channelId).toBeNull();
      const [investigationLog] = await logEntries('investigation_open', ana.id);
      expect(investigationLog?.targetType).toBe('user');

      const viaInvestigation = await panel(moderator)<{
        items: { user: { id: string }; type: string; since: string }[];
        next: string | null;
      }>('GET', `/api/admin/v1/users/${ana.id}/relationships?type=friend`);
      expect(viaInvestigation.status).toBe(200);
      expect(viaInvestigation.body.items.map((r) => r.user.id)).toEqual([friend.id]);
      expect(viaInvestigation.body.next).toBeNull();
      const [viewLog] = await logEntries('relationships_view', ana.id);
      expect(viewLog?.details).toMatchObject({
        type: 'friend',
        basis: { investigation: expect.any(String) as unknown },
      });
      expect(
        (
          await panel(otherModerator)(
            'GET',
            `/api/admin/v1/users/${ana.id}/relationships?type=friend`,
          )
        ).status,
      ).toBe(403);

      // An open report about the account opens it for anyone on the staff.
      const reportId = await reportAbout(await createUser(), ana.id);
      const viaReport = await panel(otherModerator)<{
        items: { user: { id: string }; since: string }[];
      }>('GET', `/api/admin/v1/users/${ana.id}/relationships?type=blocked`);
      expect(viaReport.status).toBe(200);
      expect(viaReport.body.items.map((r) => r.user.id)).toEqual([blocked.id]);
      const [reportLog] = await logEntries('relationships_view', ana.id);
      expect(reportLog?.staffId.toString()).toBe(otherModerator.id);
      expect(reportLog?.details).toMatchObject({ type: 'blocked', basis: { report: reportId } });
      const page = await panel(moderator)<AdminUserDetail>('GET', `/api/admin/v1/users/${ana.id}`);
      expect(page.body.openReportId).toBe(reportId);

      // The cursor: before the only one, nothing.
      const only = viaReport.body.items[0];
      if (!only) throw new Error('No relationship');
      const cursor = `${String(Date.parse(only.since))}_${only.user.id}`;
      const after = await panel(otherModerator)<{ items: unknown[] }>(
        'GET',
        `/api/admin/v1/users/${ana.id}/relationships?type=blocked&before=${cursor}`,
      );
      expect(after.status).toBe(200);
      expect(after.body.items).toEqual([]);
      expect(
        (
          await panel(otherModerator)(
            'GET',
            `/api/admin/v1/users/${ana.id}/relationships?type=blocked&before=nonsense`,
          )
        ).status,
      ).toBe(400);
      // A cursor whose id doesn't fit in a bigint: 400, not a 500 from Postgres.
      expect(
        (
          await panel(otherModerator)(
            'GET',
            `/api/admin/v1/users/${ana.id}/relationships?type=blocked&before=1_${'9'.repeat(20)}`,
          )
        ).status,
      ).toBe(400);
    }, 60_000);

    it('an appeal is not an open report about the appellant', async () => {
      const appellant = await createUser();
      await db.insert(schema.reports).values({
        id: generate(),
        reporterId: BigInt(appellant.id),
        targetType: 'appeal',
        targetUserId: BigInt(appellant.id),
        sanctionId: await insertWarning(appellant.id, admin.id),
        reason: 'other',
        comment: 'Please look at this decision again',
        priority: 2,
      });
      const list = await panel(moderator)(
        'GET',
        `/api/admin/v1/users/${appellant.id}/relationships?type=friend`,
      );
      expect(list.status).toBe(403);
      expect(list.body.code).toBe(ErrorCode.NEEDS_INVESTIGATION);
      const page = await panel(moderator)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${appellant.id}`,
      );
      expect(page.body.openReportId).toBeNull();
    }, 30_000);

    it('never on the staff: their graph, their relationships, their messages, their profile', async () => {
      // Even with an open report about them.
      await reportAbout(await createUser(), otherModerator.id);
      const graph = await panel(moderator)(
        'GET',
        `/api/admin/v1/users/${otherModerator.id}/relationships?type=friend`,
      );
      expect(graph.status).toBe(403);
      expect(graph.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      const removed = await panel(admin)(
        'POST',
        `/api/admin/v1/users/${otherModerator.id}/relationships/remove`,
        { type: 'pending_incoming', all: true, reason: 'Trying on the staff' },
      );
      expect(removed.status).toBe(403);
      expect(removed.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);

      const decision = {
        reasonCode: 'spam',
        internalNote: 'Trying to decide about the staff.',
        statement: '',
      };
      const profile = await panel(admin)(
        'POST',
        `/api/admin/v1/users/${otherModerator.id}/display-name/remove`,
        decision,
      );
      expect(profile.status).toBe(403);
      expect(profile.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);

      const server = await as(otherModerator)<{ channels: { id: string; type: string }[] }>(
        'POST',
        '/api/v1/guilds',
        { name: 'Staff room' },
      );
      const channel = server.body.channels.find((c) => c.type === 'text')?.id ?? '';
      const message = await as(otherModerator)<{ id: string }>(
        'POST',
        `/api/v1/channels/${channel}/messages`,
        { content: 'staff message' },
      );
      const messages = await panel(admin)('POST', '/api/admin/v1/messages/remove', {
        ...decision,
        messageIds: [message.body.id],
      });
      expect(messages.status).toBe(403);
      expect(messages.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      const [kept] = await db
        .select({ deletedAt: schema.messages.deletedAt })
        .from(schema.messages)
        .where(eq(schema.messages.id, BigInt(message.body.id)))
        .limit(1);
      expect(kept?.deletedAt).toBeNull();
    }, 60_000);

    it('pending requests by the staff, friendships by admins, blocks never', async () => {
      const block = await panel(admin)(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        {
          type: 'blocked',
          all: true,
          reason: 'Trying to remove blocks',
        },
      );
      expect(block.status).toBe(400);

      const pending = await panel(moderator)<{ removed: number }>(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        { type: 'pending_incoming', targetIds: [incoming.id], reason: 'Spam requests' },
      );
      expect(pending.status).toBe(200);
      expect(pending.body.removed).toBe(1);
      await waitFor(
        (e) =>
          e.channel === `user:${ana.id}` &&
          e.event === 'RELATIONSHIP_REMOVE' &&
          e.data['userId'] === incoming.id,
      );
      await waitFor(
        (e) =>
          e.channel === `user:${incoming.id}` &&
          e.event === 'RELATIONSHIP_REMOVE' &&
          e.data['userId'] === ana.id,
      );
      const left = await db
        .select()
        .from(schema.relationships)
        .where(
          and(
            eq(schema.relationships.userId, BigInt(incoming.id)),
            eq(schema.relationships.targetId, BigInt(ana.id)),
          ),
        )
        .limit(1);
      expect(left).toHaveLength(0);
      const [removeLog] = await logEntries('relationships_remove', ana.id);
      expect(removeLog?.details).toMatchObject({ type: 'pending_incoming', count: 1, all: false });
      expect(removeLog?.reason).toBe('Spam requests');

      const friendByModerator = await panel(moderator)(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        { type: 'friend', all: true, reason: 'Not mine to do' },
      );
      expect(friendByModerator.status).toBe(403);

      const both = await panel(admin)(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        {
          type: 'friend',
          targetIds: [friend.id],
          all: true,
          reason: 'Some and all',
        },
      );
      expect(both.status).toBe(400);

      const friendByAdmin = await panel(admin)<{ removed: number }>(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        { type: 'friend', all: true, reason: 'Fake friendships' },
      );
      expect(friendByAdmin.status).toBe(200);
      expect(friendByAdmin.body.removed).toBe(1);
      await waitFor(
        (e) =>
          e.channel === `user:${friend.id}` &&
          e.event === 'RELATIONSHIP_REMOVE' &&
          e.data['userId'] === ana.id,
      );

      const outgoingAll = await panel(moderator)<{ removed: number }>(
        'POST',
        `/api/admin/v1/users/${ana.id}/relationships/remove`,
        { type: 'pending_outgoing', all: true, reason: 'All the requests' },
      );
      expect(outgoingAll.body.removed).toBe(1);

      const page = await panel(moderator)<AdminUserDetail>('GET', `/api/admin/v1/users/${ana.id}`);
      expect(page.body.relationshipCounts).toEqual({
        friends: 0,
        incoming: 0,
        outgoing: 0,
        blocked: 1,
        blockedBy: 1,
      });
    }, 60_000);
  });

  describe('accounts that share an IP or a device', () => {
    it('the counts for everyone; which accounts, only admins with a reason', async () => {
      const [one, two] = await Promise.all([createUser(), createUser()]);
      const ip = `198.51.${String(Math.floor(Math.random() * 250))}.${String(1 + Math.floor(Math.random() * 250))}`;
      const device = `device-${Math.random().toString(36).slice(2)}`;
      for (const person of [one, two]) {
        await db
          .update(schema.sessions)
          .set({ ipAddress: ip, deviceId: device })
          .where(eq(schema.sessions.userId, BigInt(person.id)));
      }
      const page = await panel(moderator)<AdminUserDetail>('GET', `/api/admin/v1/users/${one.id}`);
      const session = page.body.sessions[0];
      if (!session) throw new Error('No session');
      expect(session.sharedCounts).toEqual({ ip: 1, device: 1, signupBlocks: 0 });

      const body = { sessionId: session.id, kind: 'ip', reason: 'Looks like the same person' };
      const byModerator = await panel(moderator)(
        'POST',
        `/api/admin/v1/users/${one.id}/shared-accounts`,
        body,
      );
      expect(byModerator.status).toBe(403);
      expect(
        (
          await panel(admin)('POST', `/api/admin/v1/users/${one.id}/shared-accounts`, {
            ...body,
            reason: 'short',
          })
        ).status,
      ).toBe(400);

      const byAdmin = await panel(admin)<{ items: { id: string }[] }>(
        'POST',
        `/api/admin/v1/users/${one.id}/shared-accounts`,
        body,
      );
      expect(byAdmin.status).toBe(200);
      expect(byAdmin.body.items.map((p) => p.id)).toEqual([two.id]);
      const byDevice = await panel(admin)<{ items: { id: string }[] }>(
        'POST',
        `/api/admin/v1/users/${one.id}/shared-accounts`,
        { ...body, kind: 'device' },
      );
      expect(byDevice.body.items.map((p) => p.id)).toEqual([two.id]);
      const [logged] = await logEntries('shared_accounts_view', one.id);
      expect(logged?.reason).toBe('Looks like the same person');
      expect(logged?.details).toMatchObject({ kind: 'device', accounts: 1 });

      // Someone else's session: as if it didn't exist.
      const foreign = await panel(admin)(
        'POST',
        `/api/admin/v1/users/${two.id}/shared-accounts`,
        body,
      );
      expect(foreign.status).toBe(404);
    }, 60_000);
  });

  describe("closing an account's sessions", () => {
    it('anyone on the staff, never on the staff; the gateway is told', async () => {
      const target = await createUser();
      await listen(`user:${target.id}`);
      const onStaff = await panel(moderator)(
        'POST',
        `/api/admin/v1/users/${admin.id}/sessions/revoke`,
        {
          reason: 'Trying a colleague',
        },
      );
      expect(onStaff.status).toBe(403);
      expect(
        (
          await as(nobody, ADMIN)('POST', `/api/admin/v1/users/${target.id}/sessions/revoke`, {
            reason: 'abc',
          })
        ).status,
      ).toBe(403);

      const closed = await panel(moderator)<{ closed: number }>(
        'POST',
        `/api/admin/v1/users/${target.id}/sessions/revoke`,
        { reason: 'Compromised account' },
      );
      expect(closed.status).toBe(200);
      expect(closed.body.closed).toBeGreaterThanOrEqual(1);
      const left = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.userId, BigInt(target.id)))
        .limit(5);
      expect(left).toHaveLength(0);
      const event = await waitFor(
        (e) => e.channel === `user:${target.id}` && e.event === 'SESSIONS_REVOKED',
      );
      expect(event.data).toEqual({ keepSessionId: null });
      const [logged] = await logEntries('sessions_revoke', target.id);
      expect(logged?.details).toMatchObject({ count: closed.body.closed });
      // Their cookie no longer works.
      expect((await as(target)('GET', '/api/v1/users/@me')).status).toBe(401);
    }, 60_000);
  });

  describe("the staff's join pause", () => {
    it('the owner can neither lift it nor pause over it; only the staff resumes', async () => {
      const owner = await createUser();
      const server = await as(owner)<{ id: string }>('POST', '/api/v1/guilds', { name: 'Paused' });
      expect(server.status).toBe(201);
      const guild = server.body.id;
      await listen(`guild:${guild}`);

      const paused = await panel(moderator)('PUT', `/api/admin/v1/guilds/${guild}/join-pause`, {
        durationSeconds: 3600,
        reason: 'A raid in progress',
      });
      expect(paused.status).toBe(204);
      const update = await waitFor(
        (e) =>
          e.channel === `guild:${guild}` &&
          e.event === 'GUILD_UPDATE' &&
          (e.data['joinsPause'] as { staff?: boolean } | null)?.staff === true,
      );
      expect(update.data['joinsPause']).toMatchObject({ automatic: false, staff: true });

      const detail = await panel(moderator)<{ joinsPause: { staff: boolean } | null }>(
        'GET',
        `/api/admin/v1/guilds/${guild}`,
      );
      expect(detail.body.joinsPause?.staff).toBe(true);

      const lift = await as(owner)('DELETE', `/api/v1/guilds/${guild}/join-pause`);
      expect(lift.status).toBe(403);
      expect(lift.body.code).toBe(ErrorCode.JOINS_PAUSED_BY_STAFF);
      const over = await as(owner)('PUT', `/api/v1/guilds/${guild}/join-pause`, {
        durationSeconds: 3600,
      });
      expect(over.status).toBe(403);
      expect(over.body.code).toBe(ErrorCode.JOINS_PAUSED_BY_STAFF);

      const [serverLog] = await db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.guildId, BigInt(guild)),
            eq(schema.auditLogs.action, 'guild_joins_pause'),
          ),
        )
        .orderBy(desc(schema.auditLogs.id))
        .limit(1);
      expect(serverLog?.actorId).toBeNull();
      const [staffLog] = await logEntries('guild_joins_pause', guild);
      expect(staffLog?.reason).toBe('A raid in progress');

      const resumed = await panel(moderator)('DELETE', `/api/admin/v1/guilds/${guild}/join-pause`, {
        reason: 'The raid is over',
      });
      expect(resumed.status).toBe(204);
      const after = await panel(moderator)<{ joinsPause: unknown }>(
        'GET',
        `/api/admin/v1/guilds/${guild}`,
      );
      expect(after.body.joinsPause).toBeNull();
      const [resumeLog] = await logEntries('guild_joins_resume', guild);
      expect(resumeLog?.reason).toBe('The raid is over');

      // Without a staff pause, the owner manages it as always.
      expect(
        (await as(owner)('PUT', `/api/v1/guilds/${guild}/join-pause`, { durationSeconds: 3600 }))
          .status,
      ).toBe(200);
      expect((await as(owner)('DELETE', `/api/v1/guilds/${guild}/join-pause`)).status).toBe(200);
    }, 60_000);
  });

  describe('the audit log', () => {
    it('the whole log with filters is for admins; a target’s tab, for the staff', async () => {
      const target = await createUser();
      const marker = `marker-${Math.random().toString(36).slice(2)}`;
      expect(
        (
          await panel(moderator)('POST', `/api/admin/v1/users/${target.id}/sessions/revoke`, {
            reason: marker,
          })
        ).status,
      ).toBe(200);
      expect((await panel(moderator)('GET', `/api/admin/v1/users/${target.id}`)).status).toBe(200);

      const denied = await panel(moderator)('GET', '/api/admin/v1/audit-logs');
      expect(denied.status).toBe(403);

      interface Page {
        items: {
          action: string;
          reason: string | null;
          targetId: string | null;
          staff: { id: string } | null;
        }[];
      }
      const byText = await panel(admin)<Page>('GET', `/api/admin/v1/audit-logs?q=${marker}`);
      expect(byText.status).toBe(200);
      expect(byText.body.items.map((r) => r.reason)).toEqual([marker]);

      const byTarget = await panel(admin)<Page>(
        'GET',
        `/api/admin/v1/audit-logs?targetType=user&targetId=${target.id}`,
      );
      expect(byTarget.body.items.map((r) => r.action).sort()).toEqual([
        'sessions_revoke',
        'user_view',
      ]);

      const byAction = await panel(admin)<Page>(
        'GET',
        `/api/admin/v1/audit-logs?action=sessions_revoke&staffId=${moderator.id}`,
      );
      expect(byAction.body.items.length).toBeGreaterThan(0);
      expect(
        byAction.body.items.every(
          (r) => r.action === 'sessions_revoke' && r.staff?.id === moderator.id,
        ),
      ).toBe(true);
      expect(
        (await panel(admin)('GET', '/api/admin/v1/audit-logs?action=not_an_action')).status,
      ).toBe(400);

      const tab = await panel(otherModerator)<Page>(
        'GET',
        `/api/admin/v1/users/${target.id}/audit-log`,
      );
      expect(tab.status).toBe(200);
      expect(tab.body.items.map((r) => r.action).sort()).toEqual(['sessions_revoke', 'user_view']);
      expect(
        (await as(nobody, ADMIN)('GET', `/api/admin/v1/users/${target.id}/audit-log`)).status,
      ).toBe(403);

      const owner = await createUser();
      const server = await as(owner)<{ id: string }>('POST', '/api/v1/guilds', { name: 'Logged' });
      expect((await panel(moderator)('GET', `/api/admin/v1/guilds/${server.body.id}`)).status).toBe(
        200,
      );
      const guildTab = await panel(otherModerator)<Page>(
        'GET',
        `/api/admin/v1/guilds/${server.body.id}/audit-log`,
      );
      expect(guildTab.status).toBe(200);
      expect(guildTab.body.items.map((r) => r.action)).toEqual(['guild_view']);
    }, 60_000);
  });

  describe('the global banner', () => {
    const day = 86_400_000;
    // Far in the future, so it overlaps nothing another run left.
    const base = Date.now() + (1000 + Math.floor(Math.random() * 20_000)) * day;
    const at = (offset: number) => new Date(base + offset).toISOString();
    const created: string[] = [];

    beforeAll(async () => {
      await listen('platform:broadcast');
    });

    afterAll(async () => {
      for (const id of created)
        await panel(admin)('POST', `/api/admin/v1/banners/${id}/cancel`, {});
    });

    it('only admins, one at a time, at most 14 days, English and an https link', async () => {
      const valid = {
        text: { en: 'Maintenance tonight', es: 'Mantenimiento esta noche' },
        linkUrl: 'https://status.klang.gg',
        startsAt: at(0),
        endsAt: at(2 * day),
      };
      expect((await panel(moderator)('POST', '/api/admin/v1/banners', valid)).status).toBe(403);
      expect((await panel(moderator)('GET', '/api/admin/v1/banners')).status).toBe(403);

      for (const wrong of [
        { ...valid, endsAt: at(15 * day) },
        { ...valid, text: { es: 'Solo en español' } },
        { ...valid, linkUrl: 'http://status.klang.gg' },
        { ...valid, linkUrl: 'javascript:alert(1)' },
        { ...valid, linkUrl: 'https://user:pass@status.klang.gg' },
        { ...valid, text: { en: 'Two\nlines' } },
        { ...valid, endsAt: at(0) },
        {
          ...valid,
          startsAt: new Date(Date.now() - 3_600_000).toISOString(),
          endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ]) {
        const refused = await panel(admin)('POST', '/api/admin/v1/banners', wrong);
        expect(refused.status, JSON.stringify(wrong)).toBe(400);
      }

      const banner = await panel(admin)<{
        id: string;
        text: Record<string, string>;
        linkUrl: string;
      }>('POST', '/api/admin/v1/banners', valid);
      expect(banner.status).toBe(201);
      created.push(banner.body.id);
      expect(banner.body.text).toEqual(valid.text);
      const [createLog] = await logEntries('platform_banner_create', banner.body.id);
      expect(createLog?.staffId.toString()).toBe(admin.id);

      const update = await waitFor(
        (e) => e.channel === 'platform:broadcast' && e.event === 'PLATFORM_BANNERS_UPDATE',
      );
      const banners = update.data['banners'] as { id: string }[];
      if (banners.length < 5) expect(banners.map((b) => b.id)).toContain(banner.body.id);

      const overlap = await panel(admin)('POST', '/api/admin/v1/banners', {
        ...valid,
        startsAt: at(day),
        endsAt: at(3 * day),
      });
      expect(overlap.status).toBe(409);
      expect(overlap.body.code).toBe(ErrorCode.BANNER_OVERLAP);

      const list = await panel(admin)<{
        items: { id: string; createdBy: { id: string } | null; cancelledAt: string | null }[];
      }>('GET', '/api/admin/v1/banners');
      expect(list.status).toBe(200);
      expect(list.body.items).toContainEqual(
        expect.objectContaining({
          id: banner.body.id,
          cancelledAt: null,
          createdBy: expect.objectContaining({ id: admin.id }) as unknown,
        }),
      );

      events.length = 0;
      expect(
        (await panel(admin)('POST', `/api/admin/v1/banners/${banner.body.id}/cancel`, {})).status,
      ).toBe(204);
      created.splice(created.indexOf(banner.body.id), 1);
      const afterCancel = await waitFor(
        (e) => e.channel === 'platform:broadcast' && e.event === 'PLATFORM_BANNERS_UPDATE',
      );
      expect((afterCancel.data['banners'] as { id: string }[]).map((b) => b.id)).not.toContain(
        banner.body.id,
      );
      const [cancelLog] = await logEntries('platform_banner_cancel', banner.body.id);
      expect(cancelLog).toBeDefined();
      const again = await panel(admin)(
        'POST',
        `/api/admin/v1/banners/${banner.body.id}/cancel`,
        {},
      );
      expect(again.status).toBe(404);
      expect(again.body.code).toBe(ErrorCode.UNKNOWN_BANNER);

      // Once cancelled, its window is free again.
      const next = await panel(admin)<{ id: string }>('POST', '/api/admin/v1/banners', {
        ...valid,
        startsAt: at(day),
        endsAt: at(3 * day),
        linkUrl: null,
      });
      expect(next.status).toBe(201);
      created.push(next.body.id);
    }, 60_000);
  });
});
