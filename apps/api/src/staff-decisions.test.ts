import { and, desc, eq, inArray, lte, schema } from '@klang/db';
import {
  ErrorCode,
  fromTimestamp,
  generate,
  type AdminSanction,
  type DecisionNotice,
  type DecisionNoticeContent,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { exportUserData } from './export.js';
import { valkey } from './valkey.js';

/**
 * The staff's decisions in 0.0.22 (docs/02, staff decisions and the 0.0.22 panel; docs/09; docs/18),
 * against the real API (the one in `.env`): who decides what, the catalog's rules, the notice
 * composed per treatment and its preview, the feature limits enforced in the routes, lifting a
 * decision, the person's own decisions and their appeal (once), removing messages as one
 * decision, the restricted images without the evidence bucket, and deleting all of an
 * account's messages in the background.
 *
 * Staff is granted in the database with 2FA and a session that passed it (staff.ts).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface Body {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

interface Event {
  readonly channel: string;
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `d${suffix}`,
      displayName: 'Person',
      email: `d${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

function as(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response
  return async <T = Body>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...origin, 'content-type': 'application/json', cookie: user.cookie },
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
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

async function decisionRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.platformSanctions)
    .where(eq(schema.platformSanctions.id, BigInt(id)))
    .limit(1);
  return row;
}

const section = (notice: DecisionNoticeContent | null | undefined, key: string) =>
  notice?.sections.find((s) => s.key === key);

const NOTE = 'Checked the report and the context.';

describe('staff decisions', () => {
  let admin: User;
  let moderator: User;
  let ana: User;
  let bob: User;
  let guild: string;
  let channel: string;
  let dm: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: Event[] = [];

  /** Waits for an event on a channel that passes the check. */
  async function eventOn(
    channelName: string,
    event: string,
    check: (data: Record<string, unknown>) => boolean = () => true,
  ): Promise<Record<string, unknown>> {
    for (let i = 0; i < 50; i++) {
      const found = events.find(
        (e) => e.channel === channelName && e.event === event && check(e.data),
      );
      if (found) return found.data;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${event} didn't arrive on ${channelName}`);
  }

  const send = (who: User, where: string, content: string) =>
    as(who)<{ id: string }>('POST', `/api/v1/channels/${where}/messages`, { content });

  beforeAll(async () => {
    [admin, moderator, ana, bob] = await Promise.all([
      staffMember('admin'),
      staffMember('moderator'),
      createUser(),
      createUser(),
    ]);
    const server = await as(ana)<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Decisions' },
    );
    guild = server.body.id;
    channel = server.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await as(ana)<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel}/invites`,
      {},
    );
    expect((await as(bob)('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    const opened = await as(ana)<{ channelId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [bob.id],
    });
    dm = opened.body.channelId;
    // Bob reads the app in Spanish: his notices are composed in it.
    await db
      .update(schema.userSettings)
      .set({ locale: 'es' })
      .where(eq(schema.userSettings.userId, BigInt(bob.id)));

    listener.on('message', (channelName: string, raw: string) => {
      const parsed = JSON.parse(raw) as { event: string; data: Record<string, unknown> };
      events.push({ channel: channelName, ...parsed });
    });
    await listener.subscribe(`user:${bob.id}`, `user:${ana.id}`, `guild:${guild}`);
  }, 60_000);

  afterAll(async () => {
    await listener.quit();
  });

  it('only the staff decides; a server’s suspension, only admins; never about the staff', async () => {
    const body = { type: 'warning', userId: bob.id, reasonCode: 'spam', internalNote: NOTE };
    expect((await as(ana, ADMIN)('POST', '/api/admin/v1/sanctions', body)).body.code).toBe(
      ErrorCode.NOT_STAFF,
    );
    const suspend = await panel(moderator)('POST', '/api/admin/v1/sanctions', {
      type: 'guild_suspension',
      guildId: guild,
      reasonCode: 'scam',
      internalNote: NOTE,
    });
    expect(suspend.status).toBe(403);
    const aboutStaff = await panel(moderator)('POST', '/api/admin/v1/sanctions', {
      ...body,
      userId: admin.id,
    });
    expect(aboutStaff.status).toBe(403);
    // A removal goes through its own routes.
    const removal = await panel(moderator)('POST', '/api/admin/v1/sanctions', {
      ...body,
      type: 'content_removal',
    });
    expect(removal.status).toBe(400);
  }, 30_000);

  it('the catalog decides what each code allows, field by field', async () => {
    const decide = (extra: Record<string, unknown>) =>
      panel(moderator)('POST', '/api/admin/v1/sanctions', {
        userId: bob.id,
        internalNote: NOTE,
        ...extra,
      });
    // `underage` only allows the ban.
    const warning = await decide({ type: 'warning', reasonCode: 'underage' });
    expect(warning.status).toBe(400);
    expect(warning.body.details?.['reasonCode']).toBeTypeOf('string');
    // A code whose rule isn't in the terms yet isn't offered.
    expect((await decide({ type: 'warning', reasonCode: 'report_abuse' })).status).toBe(400);
    // A restricted one, never a warning; a ban only with both confirmations and no note.
    expect((await decide({ type: 'warning', reasonCode: 'child_sexual_content' })).status).toBe(
      400,
    );
    const unconfirmed = await decide({ type: 'ban', reasonCode: 'child_sexual_content' });
    expect(unconfirmed.body.details?.['evidenceConfirmed']).toBeTypeOf('string');
    expect(unconfirmed.body.details?.['authorityNotice']).toBeTypeOf('string');
    const withNote = await decide({
      type: 'ban',
      reasonCode: 'child_sexual_content',
      statement: 'a note',
      evidenceConfirmed: true,
      authorityNotice: 'sent',
    });
    expect(withNote.body.details?.['statement']).toBeTypeOf('string');
    // Durations and limits from DECISION_DURATIONS and the code's limits.
    expect(
      (await decide({ type: 'suspension', reasonCode: 'spam', durationHours: 5 })).status,
    ).toBe(400);
    const limits = await decide({
      type: 'feature_limit',
      reasonCode: 'spam',
      durationHours: 24,
      limits: ['purchases'],
    });
    expect(limits.body.details?.['limits']).toBeTypeOf('string');
    // The internal note is mandatory, 10 to 1000.
    expect(
      (await decide({ type: 'warning', reasonCode: 'spam', internalNote: 'short' })).status,
    ).toBe(400);
  }, 30_000);

  it('the preview composes exactly what would be sent, in both languages, and writes nothing', async () => {
    const before = await db
      .select({ id: schema.platformSanctions.id })
      .from(schema.platformSanctions)
      .where(eq(schema.platformSanctions.userId, BigInt(bob.id)))
      .limit(100);
    const preview = await panel(moderator)<{
      recipient: DecisionNoticeContent;
      staff: DecisionNoticeContent;
    }>('POST', '/api/admin/v1/sanctions/preview', {
      type: 'feature_limit',
      userId: bob.id,
      reasonCode: 'spam',
      durationHours: 24 * 7,
      limits: ['direct_messages'],
      statement: 'Para de mandar enlaces.',
      internalNote: '',
    });
    expect(preview.status).toBe(200);
    expect(preview.body.recipient.locale).toBe('es');
    expect(preview.body.recipient.title).toBe('Hemos limitado algunas funciones de tu cuenta');
    expect(preview.body.staff.locale).toBe('en');
    expect(preview.body.staff.title).toBe('We’ve limited some features of your account');
    expect(section(preview.body.recipient, 'statement')?.text).toBe('Para de mandar enlaces.');
    expect(section(preview.body.recipient, 'reference')?.text).toMatch(/^Decisión — · /);
    const after = await db
      .select({ id: schema.platformSanctions.id })
      .from(schema.platformSanctions)
      .where(eq(schema.platformSanctions.userId, BigInt(bob.id)))
      .limit(100);
    expect(after).toHaveLength(before.length);
  }, 30_000);

  it('a warning: the notice in their language, the bell, the first note and the log', async () => {
    const sent = await send(bob, channel, 'join my other server');
    const warned = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'warning',
      userId: bob.id,
      reasonCode: 'spam',
      statement: 'Sin enlaces a otros servidores.',
      internalNote: NOTE,
      messageIds: [sent.body.id],
    });
    expect(warned.status).toBe(201);
    expect(warned.body.reasonCode).toBe('spam');
    expect(warned.body.treatment).toBe('standard');
    expect(warned.body.source).toBe('staff_review');
    const row = await decisionRow(warned.body.id);
    expect(row?.noticeRecipientId?.toString()).toBe(bob.id);
    expect(row?.noticeSentAt).not.toBeNull();
    const notice = row?.notice as unknown as DecisionNoticeContent;
    expect(notice.locale).toBe('es');
    expect(notice.title).toBe('Un aviso del equipo de Klang');
    // The facts name the place: standard treatment.
    expect(section(notice, 'facts')?.text).toContain('#');
    expect(section(notice, 'facts')?.text).toContain('Decisions');

    const applied = await eventOn(
      `user:${bob.id}`,
      'SANCTION_APPLIED',
      (d) => d['id'] === row?.id.toString(),
    );
    expect(applied['reasonCode']).toBe('spam');
    expect((applied['notice'] as DecisionNoticeContent).title).toBe('Un aviso del equipo de Klang');
    await eventOn(`user:${bob.id}`, 'NOTIFICATION_CREATE', (d) => d['type'] === 'warning');

    const [note] = await db
      .select()
      .from(schema.staffNotes)
      .where(
        and(
          eq(schema.staffNotes.targetType, 'decision'),
          eq(schema.staffNotes.targetId, BigInt(warned.body.id)),
        ),
      )
      .limit(1);
    expect(note?.body).toBe(NOTE);
    const [log] = await db
      .select()
      .from(schema.staffAuditLogs)
      .where(
        and(
          eq(schema.staffAuditLogs.action, 'sanction_create'),
          eq(schema.staffAuditLogs.targetId, BigInt(bob.id)),
        ),
      )
      .orderBy(desc(schema.staffAuditLogs.id))
      .limit(1);
    expect(log?.reason).toBe(NOTE);
    expect(log?.details).toMatchObject({
      decision: warned.body.id,
      reasonCode: 'spam',
      treatment: 'standard',
    });
    // GET /sanctions/:id: with its notes.
    const detail = await panel(moderator)<{ notes: { body: string }[]; notice: unknown }>(
      'GET',
      `/api/admin/v1/sanctions/${warned.body.id}`,
    );
    expect(detail.body.notes.map((n) => n.body)).toEqual([NOTE]);
    expect(detail.body.notice).toMatchObject({ locale: 'es' });
    // The person acknowledges it, as before.
    await db
      .update(schema.platformSanctions)
      .set({ acknowledgedAt: new Date() })
      .where(eq(schema.platformSanctions.id, BigInt(warned.body.id)));
  }, 30_000);

  it('protected: fewer facts; restricted: neither facts nor the note, and a generic rule', async () => {
    const harasser = await createUser();
    const invite = await as(ana)<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel}/invites`,
      {},
    );
    await as(harasser)('POST', `/api/v1/invites/${invite.body.code}`);
    const message = await send(harasser, channel, 'something nasty');
    const protectedOne = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'warning',
      userId: harasser.id,
      reasonCode: 'harassment',
      internalNote: NOTE,
      messageIds: [message.body.id],
    });
    expect(protectedOne.status).toBe(201);
    expect(protectedOne.body.treatment).toBe('protected');
    const facts = section(protectedOne.body.notice, 'facts')?.text ?? '';
    expect(facts).toContain('Decisions');
    expect(facts).not.toContain('#');

    const restricted = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'ban',
      userId: harasser.id,
      reasonCode: 'terrorist_content',
      internalNote: NOTE,
      evidenceConfirmed: true,
      authorityNotice: 'not_required',
      messageIds: [message.body.id],
    });
    expect(restricted.status).toBe(201);
    expect(restricted.body.treatment).toBe('restricted');
    expect(restricted.body.reason).toBe('');
    expect(restricted.body.evidencePreserved).toBe(true);
    const keys = restricted.body.notice?.sections.map((s) => s.key) ?? [];
    expect(keys).not.toContain('facts');
    expect(keys).not.toContain('statement');
    expect(section(restricted.body.notice, 'rule')?.url).toMatch(/\/legal\/terms$/);
    // The ban keeps them out (and its own notice is reachable while banned).
    expect((await as(harasser)('GET', '/api/v1/users/@me')).body.code).toBe(
      ErrorCode.ACCOUNT_SANCTIONED,
    );
    const mine = await as(harasser)<DecisionNotice>('GET', '/api/v1/users/@me/sanction');
    expect(mine.body.treatment).toBe('restricted');
    expect(mine.body.notice?.title).toBeTypeOf('string');
    // Not even the code: it alone would say what it was about (docs/18, restricted).
    expect(mine.body.reasonCode).toBeNull();
  }, 30_000);

  it('a restricted case never tells the person its code: notice, event, bell and export', async () => {
    const author = await createUser();
    const invite = await as(ana)<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel}/invites`,
      {},
    );
    await as(author)('POST', `/api/v1/invites/${invite.body.code}`);
    await listener.subscribe(`user:${author.id}`);
    const message = await send(author, channel, 'propaganda');
    const removed = await panel(moderator)<{ decision: string }>(
      'POST',
      '/api/admin/v1/messages/remove',
      {
        reasonCode: 'terrorist_content',
        internalNote: NOTE,
        statement: '',
        evidenceConfirmed: true,
        authorityNotice: 'not_required',
        messageIds: [message.body.id],
      },
    );
    expect(removed.status).toBe(201);
    const event = await eventOn(
      `user:${author.id}`,
      'DECISION_NOTICE',
      (d) => (d['decision'] as DecisionNotice).id === removed.body.decision,
    );
    expect((event['decision'] as DecisionNotice).treatment).toBe('restricted');
    expect((event['decision'] as DecisionNotice).reasonCode).toBeNull();
    const listed = await as(author)<{ items: DecisionNotice[] }>(
      'GET',
      '/api/v1/users/@me/decisions',
    );
    expect(listed.body.items.map((d) => d.reasonCode)).toEqual([null]);
    const bell = await db
      .select({ data: schema.notifications.data })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.userId, BigInt(author.id)),
          eq(schema.notifications.type, 'decision'),
        ),
      )
      .limit(5);
    expect(bell).toHaveLength(1);
    expect(bell[0]?.data).toEqual({ type: 'content_removal' });
    // The GDPR export says the same as the notice (docs/18: legal to confirm).
    let exported = '';
    for await (const chunk of exportUserData(BigInt(author.id), null)) exported += chunk;
    expect(exported).not.toContain('terrorist_content');
    const parsed = JSON.parse(exported) as { sanctions: { reasonCode: string | null }[] };
    expect(parsed.sanctions.map((s) => s.reasonCode)).toEqual([null]);
  }, 30_000);

  it('a feature limit: enforced in the routes, explained, and lifted', async () => {
    const limited = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'feature_limit',
      userId: bob.id,
      reasonCode: 'spam',
      durationHours: 24,
      limits: ['direct_messages', 'friend_requests'],
      internalNote: NOTE,
    });
    expect(limited.status).toBe(201);
    expect(limited.body.inForce).toBe(true);
    // The cache of the account state went with the decision.
    expect(await valkey.exists(`account:state:${bob.id}`)).toBe(0);
    const update = await eventOn(
      `user:${bob.id}`,
      'FEATURE_LIMITS_UPDATE',
      (d) => (d['limits'] as unknown[]).length === 2,
    );
    expect(update['limits']).toContainEqual(
      expect.objectContaining({ kind: 'direct_messages', decision: limited.body.id }),
    );
    // Neither bars nor warns: `DECISION_NOTICE` and the bell's `decision`, not SANCTION_APPLIED.
    await eventOn(
      `user:${bob.id}`,
      'DECISION_NOTICE',
      (d) => (d['decision'] as DecisionNotice).id === limited.body.id,
    );
    await eventOn(`user:${bob.id}`, 'NOTIFICATION_CREATE', (d) => d['type'] === 'decision');
    expect(
      events.some((e) => e.event === 'SANCTION_APPLIED' && e.data['id'] === limited.body.id),
    ).toBe(false);

    // Writing in the DM, reacting there, opening a new one: 3009 with the details.
    const written = await as(bob)('POST', `/api/v1/channels/${dm}/messages`, { content: 'hi' });
    expect(written.status).toBe(403);
    expect(written.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    expect(written.body.details).toMatchObject({
      limit: 'direct_messages',
      decision: limited.body.id,
    });
    expect(written.body.details?.['until']).toBeTypeOf('string');
    const stranger = await createUser();
    const open = await as(bob)('POST', '/api/v1/users/@me/channels', {
      recipientIds: [stranger.id],
    });
    expect(open.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    const request = await as(bob)('POST', '/api/v1/users/@me/relationships', {
      username: stranger.username,
    });
    expect(request.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    // Sending an invite by DM, to a new one or to the one he has: the same limit (it's checked
    // where DMs are opened and where messages are sent, not per route; docs/09, the 0.0.22 review).
    const invite = await as(bob)<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel}/invites`,
      {},
    );
    expect(invite.status).toBe(201);
    for (const recipient of [{ userId: stranger.id }, { channelId: dm }]) {
      const shared = await as(bob)(
        'POST',
        `/api/v1/invites/${invite.body.code}/messages`,
        recipient,
      );
      expect(shared.status).toBe(403);
      expect(shared.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    }
    // Typing and asking for an upload in the DM, too.
    expect((await as(bob)('POST', `/api/v1/channels/${dm}/typing`, {})).body.code).toBe(
      ErrorCode.FEATURE_LIMITED,
    );
    const upload = await as(bob)('POST', `/api/v1/channels/${dm}/attachments`, {
      filename: 'a.png',
      contentType: 'image/png',
      sizeBytes: 1000,
    });
    expect(upload.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    // The rest works: writing in the server.
    expect((await send(bob, channel, 'still here')).status).toBe(201);
    expect((await as(bob)('POST', `/api/v1/channels/${channel}/typing`, {})).status).toBe(204);
    // Nobody else notices: Ana writes in the DM.
    expect((await send(ana, dm, 'hello?')).status).toBe(201);

    // Lifted: the notice gains its `lifted` section, and he can write again.
    const revoked = await panel(moderator)(
      'POST',
      `/api/admin/v1/sanctions/${limited.body.id}/revoke`,
      {
        reason: 'It was a mistake',
      },
    );
    expect(revoked.status).toBe(204);
    const row = await decisionRow(limited.body.id);
    expect(row?.revokedAt).not.toBeNull();
    const notice = row?.notice as unknown as DecisionNoticeContent;
    expect(notice.sections[0]?.key).toBe('lifted');
    expect(notice.sections[0]?.text).toContain('Hemos levantado esta decisión');
    await eventOn(
      `user:${bob.id}`,
      'DECISION_NOTICE',
      (d) =>
        (d['decision'] as DecisionNotice).id === limited.body.id &&
        (d['decision'] as DecisionNotice).revokedAt !== null,
    );
    await eventOn(
      `user:${bob.id}`,
      'FEATURE_LIMITS_UPDATE',
      (d) => (d['limits'] as unknown[]).length === 0,
    );
    expect((await send(bob, dm, 'back')).status).toBe(201);
    // The revocation points at the account now (its tab).
    const [log] = await db
      .select()
      .from(schema.staffAuditLogs)
      .where(
        and(
          eq(schema.staffAuditLogs.action, 'sanction_revoke'),
          eq(schema.staffAuditLogs.targetId, BigInt(bob.id)),
        ),
      )
      .limit(1);
    expect(log?.targetType).toBe('user');
    expect(log?.details).toMatchObject({ sanction: limited.body.id });
  }, 60_000);

  it('the reports and purchases limits: reporting and buying stop, appealing and the portal don’t', async () => {
    const carol = await createUser();
    const limited = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'feature_limit',
      userId: carol.id,
      reasonCode: 'payment_abuse',
      durationHours: 24 * 30,
      limits: ['purchases'],
      internalNote: NOTE,
    });
    expect(limited.status).toBe(201);
    const checkout = await as(carol)('POST', '/api/v1/billing/checkout', {
      product: 'plus',
      interval: 'month',
    });
    expect(checkout.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    expect((await as(carol)('POST', '/api/v1/overture/checkout')).body.code).toBe(
      ErrorCode.FEATURE_LIMITED,
    );
    expect((await as(carol)('POST', '/api/v1/billing/portal')).body.code).not.toBe(
      ErrorCode.FEATURE_LIMITED,
    );

    const dave = await createUser();
    const reportsLimit = await db
      .insert(schema.platformSanctions)
      .values({
        id: generate(),
        userId: BigInt(dave.id),
        type: 'feature_limit',
        reason: '',
        createdBy: BigInt(moderator.id),
        expiresAt: new Date(Date.now() + 86_400_000),
        reasonCode: 'report_abuse',
        limits: ['reports'],
        noticeRecipientId: BigInt(dave.id),
      })
      .returning();
    // Written by hand: the account state the API keeps for 5 minutes is forgotten, as deciding does.
    await valkey.del(`account:state:${dave.id}`);
    const reported = await as(dave)('POST', '/api/v1/reports', {
      targetType: 'user',
      userId: bob.id,
      reason: 'spam',
    });
    expect(reported.body.code).toBe(ErrorCode.FEATURE_LIMITED);
    // Appealing the very decision is another route.
    const appeal = await as(dave)(
      'POST',
      `/api/v1/users/@me/decisions/${reportsLimit[0]?.id.toString() ?? ''}/appeal`,
      {
        text: 'I only reported real spam, please look again.',
      },
    );
    expect(appeal.status).toBe(204);
  }, 30_000);

  it('a ban stays in force however many decisions come after (the window of activeSanction)', async () => {
    const erin = await createUser();
    const ban = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'ban',
      userId: erin.id,
      reasonCode: 'spam',
      internalNote: NOTE,
    });
    expect(ban.status).toBe(201);
    // 60 later removals and warnings, never revoked: before, the ban fell out of the 50.
    await db.insert(schema.platformSanctions).values(
      Array.from({ length: 60 }, (_, i) => ({
        id: generate(),
        userId: BigInt(erin.id),
        type: i % 2 === 0 ? ('content_removal' as const) : ('warning' as const),
        reason: '',
        createdBy: BigInt(moderator.id),
        acknowledgedAt: new Date(),
        reasonCode: 'spam',
      })),
    );
    await valkey.del(`account:state:${erin.id}`);
    expect((await as(erin)('GET', '/api/v1/users/@me')).body.code).toBe(
      ErrorCode.ACCOUNT_SANCTIONED,
    );
    const mine = await as(erin)<DecisionNotice>('GET', '/api/v1/users/@me/sanction');
    expect(mine.body.id).toBe(ban.body.id);
  }, 30_000);

  it('the person’s decisions: theirs only, by cursor, and each one appealed once', async () => {
    const list = await as(bob)<{ items: DecisionNotice[]; next: string | null }>(
      'GET',
      '/api/v1/users/@me/decisions',
    );
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThanOrEqual(2);
    // Never the internal note nor who decided.
    expect(JSON.stringify(list.body)).not.toContain(NOTE);
    expect(JSON.stringify(list.body)).not.toContain(moderator.id);
    const warning = list.body.items.find((d) => d.type === 'warning');
    expect(warning?.notice?.locale).toBe('es');
    // Someone else's is one that doesn't exist.
    expect((await as(ana)('GET', `/api/v1/users/@me/decisions/${warning?.id ?? ''}`)).status).toBe(
      404,
    );

    const appeal = (text: string) =>
      as(bob)('POST', `/api/v1/users/@me/decisions/${warning?.id ?? ''}/appeal`, { text });
    expect((await appeal('I think the link was fine, it was my own server.')).status).toBe(204);
    const twice = await appeal('Again, the link was fine, it was my own server.');
    expect(twice.status).toBe(400);
    expect(twice.body.details?.['appeal']).toBeTypeOf('string');
    const one = await as(bob)<DecisionNotice>(
      'GET',
      `/api/v1/users/@me/decisions/${warning?.id ?? ''}`,
    );
    expect(one.body.appealed).toBe(true);
    // The appeal is in the queue, pointing at the decision.
    const [report] = await db
      .select()
      .from(schema.reports)
      .where(
        and(
          eq(schema.reports.targetType, 'appeal'),
          eq(schema.reports.sanctionId, BigInt(warning?.id ?? '0')),
        ),
      )
      .limit(1);
    expect(report?.reporterId.toString()).toBe(bob.id);
    // A lifted one isn't appealed.
    const lifted = list.body.items.find((d) => d.revokedAt !== null);
    const late = await as(bob)('POST', `/api/v1/users/@me/decisions/${lifted?.id ?? ''}/appeal`, {
      text: 'This was lifted already, but just in case.',
    });
    expect(late.status).toBe(400);
  }, 30_000);

  it('two appeals of the same decision at once file one', async () => {
    const person = await createUser();
    const decided = await panel(moderator)<AdminSanction>('POST', '/api/admin/v1/sanctions', {
      type: 'warning',
      userId: person.id,
      reasonCode: 'spam',
      internalNote: NOTE,
    });
    expect(decided.status).toBe(201);
    const appeal = () =>
      as(person)('POST', `/api/v1/users/@me/decisions/${decided.body.id}/appeal`, {
        text: 'I think this was a mistake, please look again.',
      });
    const answers = await Promise.all([appeal(), appeal(), appeal()]);
    expect(answers.map((a) => a.status).sort()).toEqual([204, 400, 400]);
    const filed = await db
      .select({ id: schema.reports.id })
      .from(schema.reports)
      .where(
        and(
          eq(schema.reports.targetType, 'appeal'),
          eq(schema.reports.sanctionId, BigInt(decided.body.id)),
        ),
      )
      .limit(5);
    expect(filed).toHaveLength(1);
  }, 30_000);

  it('removing messages: up to 50 of one author in one decision, tombstones and their events', async () => {
    const first = await send(bob, channel, 'spam one');
    const second = await send(bob, channel, 'spam two');
    const anas = await send(ana, channel, 'not spam');
    const body = { reasonCode: 'spam', internalNote: NOTE, statement: 'Sin spam.' };
    // Of different authors: 400.
    const mixed = await panel(moderator)('POST', '/api/admin/v1/messages/remove', {
      ...body,
      messageIds: [first.body.id, anas.body.id],
    });
    expect(mixed.status).toBe(400);
    // The old body (only a reason) isn't a decision.
    expect(
      (
        await panel(moderator)('POST', `/api/admin/v1/messages/${first.body.id}/remove`, {
          reason: 'spam',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await panel(moderator)('POST', '/api/admin/v1/messages/remove', {
          ...body,
          messageIds: Array.from({ length: 51 }, () => first.body.id),
        })
      ).status,
    ).toBe(400);

    const removed = await panel(moderator)<{ decision: string }>(
      'POST',
      '/api/admin/v1/messages/remove',
      {
        ...body,
        // The panel sends the whole decision body: what isn't part of a removal is ignored.
        type: 'content_removal',
        userId: bob.id,
        messageIds: [first.body.id, second.body.id],
      },
    );
    expect(removed.status).toBe(201);
    const row = await decisionRow(removed.body.decision);
    expect(row?.type).toBe('content_removal');
    expect(row?.facts).toMatchObject({ kind: 'messages', count: 2 });
    expect((row?.notice as unknown as DecisionNoticeContent).title).toBe(
      'Hemos quitado 2 mensajes tuyos',
    );
    const tombstones = await db
      .select({ deletedAt: schema.messages.deletedAt, content: schema.messages.content })
      .from(schema.messages)
      .where(inArray(schema.messages.id, [BigInt(first.body.id), BigInt(second.body.id)]))
      .limit(2);
    expect(tombstones.every((m) => m.deletedAt !== null && m.content === '')).toBe(true);
    await eventOn(`guild:${guild}`, 'MESSAGE_DELETE', (d) => d['id'] === first.body.id);
    await eventOn(`guild:${guild}`, 'MESSAGE_DELETE', (d) => d['id'] === second.body.id);
    await eventOn(
      `user:${bob.id}`,
      'DECISION_NOTICE',
      (d) => (d['decision'] as DecisionNotice).id === removed.body.decision,
    );
    const logs = await db
      .select()
      .from(schema.staffAuditLogs)
      .where(
        and(
          eq(schema.staffAuditLogs.action, 'message_remove'),
          inArray(schema.staffAuditLogs.targetId, [BigInt(first.body.id), BigInt(second.body.id)]),
        ),
      )
      .limit(2);
    expect(logs.map((l) => (l.details as { decision?: string }).decision)).toEqual([
      removed.body.decision,
      removed.body.decision,
    ]);
    // Already removed: nothing is decided again.
    const again = await panel(moderator)(
      'POST',
      `/api/admin/v1/messages/${first.body.id}/remove`,
      body,
    );
    expect(again.status).toBe(204);
  }, 30_000);

  it('a restricted image without the private evidence bucket isn’t removed', async () => {
    // This environment has no R2_EVIDENCE_BUCKET (docs/02): the API says so and touches nothing.
    await db
      .update(schema.users)
      .set({
        avatarUrl: `${process.env['R2_PUBLIC_BASE_URL'] ?? ''}/avatars/${bob.id}/${generate().toString()}.png`,
      })
      .where(eq(schema.users.id, BigInt(bob.id)));
    const attempt = await panel(moderator)('POST', `/api/admin/v1/users/${bob.id}/avatar/remove`, {
      reasonCode: 'child_sexual_content',
      internalNote: NOTE,
      evidenceConfirmed: true,
      authorityNotice: 'sent',
    });
    expect(attempt.status).toBe(503);
    expect(attempt.body.code).toBe(ErrorCode.EVIDENCE_STORAGE_UNAVAILABLE);
    const [user] = await db
      .select({ avatarUrl: schema.users.avatarUrl })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(bob.id)))
      .limit(1);
    expect(user?.avatarUrl).not.toBeNull();
    await db
      .update(schema.users)
      .set({ avatarUrl: null })
      .where(eq(schema.users.id, BigInt(bob.id)));
  }, 30_000);

  it('deleting all of an account’s messages: admins, the count confirmed, in the background', async () => {
    const frank = await createUser();
    const invite = await as(ana)<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel}/invites`,
      {},
    );
    await as(frank)('POST', `/api/v1/invites/${invite.body.code}`);
    for (let i = 0; i < 4; i++) await send(frank, channel, `flood ${String(i)}`);
    // Six more straight into the table (the message rate limit stops a seventh): with ten, one
    // more after the decision stays within the preview's tolerance.
    await db.insert(schema.messages).values(
      Array.from({ length: 6 }, (_, i) => ({
        id: generate(),
        channelId: BigInt(channel),
        guildId: BigInt(guild),
        authorId: BigInt(frank.id),
        content: `flood ${String(i + 4)}`,
      })),
    );
    expect(
      (await panel(moderator)('GET', `/api/admin/v1/users/${frank.id}/messages/summary`)).status,
    ).toBe(403);
    const summary = await panel(admin)<{ messages: number; channels: number; servers: number }>(
      'GET',
      `/api/admin/v1/users/${frank.id}/messages/summary`,
    );
    // Their four, and the join notice the server may leave in their name.
    expect(summary.body.messages).toBeGreaterThanOrEqual(10);
    expect(summary.body).toMatchObject({ channels: 1, servers: 1 });
    const count = summary.body.messages;
    const body = { reasonCode: 'spam', internalNote: NOTE, statement: '' };
    const wrongCount = await panel(admin)(
      'POST',
      `/api/admin/v1/users/${frank.id}/messages/delete-all`,
      {
        ...body,
        expectedCount: 40,
      },
    );
    expect(wrongCount.status).toBe(409);
    expect(wrongCount.body.code).toBe(ErrorCode.MESSAGE_COUNT_CHANGED);
    const restricted = await panel(admin)(
      'POST',
      `/api/admin/v1/users/${frank.id}/messages/delete-all`,
      {
        ...body,
        reasonCode: 'terrorist_content',
        evidenceConfirmed: true,
        authorityNotice: 'sent',
        expectedCount: 4,
      },
    );
    expect(restricted.status).toBe(400);
    // One written after the decision (an id from an hour later): the job leaves it, and it
    // stops at what existed when it was decided (docs/09, the 0.0.22 review).
    const later = fromTimestamp(Date.now() + 3_600_000);
    await db.insert(schema.messages).values({
      id: later,
      channelId: BigInt(channel),
      guildId: BigInt(guild),
      authorId: BigInt(frank.id),
      content: 'written while the job runs',
    });

    const started = await panel(admin)<{ decision: string }>(
      'POST',
      `/api/admin/v1/users/${frank.id}/messages/delete-all`,
      { ...body, expectedCount: count },
    );
    expect(started.status).toBe(202);
    // In the background: the notice is composed when it ends, with the real count.
    let row = await decisionRow(started.body.decision);
    for (let i = 0; i < 50 && row?.notice === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      row = await decisionRow(started.body.decision);
    }
    expect(row?.facts).toMatchObject({ kind: 'messages', count });
    expect((row?.notice as unknown as DecisionNoticeContent).title).toBe(
      `We’ve removed ${String(count)} of your messages`,
    );
    const bulk = await eventOn(
      `guild:${guild}`,
      'MESSAGE_DELETE_BULK',
      (d) => d['channelId'] === channel,
    );
    expect((bulk['ids'] as string[]).length).toBe(count);
    const left = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.authorId, BigInt(frank.id)),
          lte(schema.messages.id, BigInt(started.body.decision)),
        ),
      )
      .limit(20);
    expect(left.length).toBe(count);
    const stillLive = await db
      .select({ deletedAt: schema.messages.deletedAt })
      .from(schema.messages)
      .where(
        inArray(
          schema.messages.id,
          left.map((m) => m.id),
        ),
      )
      .limit(10);
    expect(stillLive.every((m) => m.deletedAt !== null)).toBe(true);
    const [afterwards] = await db
      .select({ deletedAt: schema.messages.deletedAt, content: schema.messages.content })
      .from(schema.messages)
      .where(eq(schema.messages.id, later))
      .limit(1);
    expect(afterwards).toEqual({ deletedAt: null, content: 'written while the job runs' });
    await db.delete(schema.messages).where(eq(schema.messages.id, later));
    const [log] = await db
      .select()
      .from(schema.staffAuditLogs)
      .where(
        and(
          eq(schema.staffAuditLogs.action, 'messages_delete_all'),
          eq(schema.staffAuditLogs.targetId, BigInt(frank.id)),
        ),
      )
      .limit(1);
    expect(log?.details).toMatchObject({ decision: started.body.decision, expectedCount: count });

    // One at a time per account: with the lock taken, 409.
    await valkey.set(`staff:delete-all:${frank.id}`, admin.id, 'EX', 60);
    await send(frank, channel, 'one more');
    const running = await panel(admin)(
      'POST',
      `/api/admin/v1/users/${frank.id}/messages/delete-all`,
      {
        ...body,
        expectedCount: 1,
      },
    );
    expect(running.body.code).toBe(ErrorCode.MESSAGES_DELETION_RUNNING);
    await valkey.del(`staff:delete-all:${frank.id}`);
  }, 60_000);
});
