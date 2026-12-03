import { and, desc, eq, inArray, schema } from '@klang/db';
import {
  ApplicationFlag,
  DEVELOPER_TERMS_VERSION,
  ErrorCode,
  UserFlag,
  VERIFIED_BOT_GUILD_LIMIT,
  generate,
  type AdminApplication,
  type AdminReport,
  type AdminVerificationRequestPage,
  type Application,
  type ApplicationVerification,
  type AuthorizeInfo,
  type CreatedApplication,
  type MyReport,
  type PublicUser,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Verifying bots (Klang 0.0.28, D.10) against the real API of the `.env`: the cap of 100 servers
 * for an unverified bot (6133) and a verified one's own limit (6132), asking from the portal
 * (only the owner, Q3's eligibility, the states 4111/4112), the staff's queue and decision (only
 * admins, 4113, the staff log, the owner's bell, the bot's mark), the compatible flag, and
 * reporting an application.
 *
 * The 100 servers are bare rows straight in the database (a server per installation), deleted
 * at the end with everything else these tests create.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PASSWORD = 'a-long-enough-password';

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `v${suffix}`,
      displayName: 'Verifier',
      email: `v${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id, username: `v${suffix}` };
}

function as(user: { cookie: string }, origin: { origin: string } = WEB) {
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

const REQUEST = {
  privacyPolicyUrl: 'https://lumen.example/privacy',
  termsOfServiceUrl: 'https://lumen.example/terms',
  intents: { messageContent: 'It reads commands written with a prefix, like !roll 2d6.' },
};

async function bellOf(userId: string) {
  return db
    .select()
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, BigInt(userId)),
        eq(schema.notifications.type, 'bot_beta_request'),
      ),
    )
    .orderBy(desc(schema.notifications.id))
    .limit(5);
}

async function staffLog(targetId: string) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(eq(schema.staffAuditLogs.targetId, BigInt(targetId)))
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(10);
}

describe('verifying bots (0.0.28, D.10)', () => {
  /** In the beta, owner of the application and of two servers. */
  let ana: User;
  /** In the beta, but not the owner. */
  let luis: User;
  let moderator: User;
  let admin: User;
  let asAna: ReturnType<typeof as>;
  let lumen: Application;
  let first: string;
  let second: string;
  /** The bare servers that fill the bot's 100. */
  const fillers: bigint[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, luis, moderator, admin].flatMap((u) => [
      `rl:global:${u.id}`,
      `rl:application-manage:${u.id}`,
      `rl:verification-request:${u.id}`,
      `rl:bot-install:${u.id}`,
      `rl:report:${u.id}`,
    ]);
    await valkey.del(...keys);
  }

  const install = (guildId: string) =>
    asAna('POST', '/api/v1/oauth2/authorize', {
      clientId: lumen.compatId,
      guildId,
      permissions: '0',
    });

  beforeAll(async () => {
    [ana, luis, moderator, admin] = await Promise.all([
      createUser(),
      createUser(),
      staffMember('moderator'),
      staffMember('admin'),
    ]);
    asAna = as(ana);
    for (const user of [ana, luis]) {
      await db.insert(schema.botDevelopers).values({
        userId: BigInt(user.id),
        termsVersion: DEVELOPER_TERMS_VERSION,
        termsAcceptedAt: new Date(),
      });
    }
    first = (await asAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'First' })).body.id;
    second = (await asAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'Second' })).body.id;
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Lumen',
    });
    expect(created.status).toBe(201);
    lumen = created.body.application;
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    if (fillers.length > 0)
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, fillers));
    await sql.end();
    valkey.disconnect();
  });

  describe('the cap', () => {
    it('an unverified bot goes into its 100th server and not the 101st (6133)', async () => {
      // 99 bare servers with Lumen in them.
      for (let i = 0; i < 99; i++) fillers.push(generate());
      await db
        .insert(schema.guilds)
        .values(fillers.map((id) => ({ id, type: 'server' as const, name: 'Filler' })));
      await db
        .insert(schema.applicationInstallations)
        .values(fillers.map((guildId) => ({ applicationId: BigInt(lumen.id), guildId })));

      expect((await install(first)).status).toBe(201);

      const screen = await asAna<AuthorizeInfo>(
        'GET',
        `/api/v1/oauth2/authorize?client_id=${lumen.compatId}&scope=bot&permissions=0`,
      );
      expect(screen.body.application).toMatchObject({
        guildLimitReached: true,
        verificationRequired: true,
        verified: false,
      });

      const refused = await install(second);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe(ErrorCode.BOT_VERIFICATION_REQUIRED);
      expect(refused.body.details?.['max']).toBe(100);
    });
  });

  describe('asking (the portal)', () => {
    it('only the owner sees and asks for it (404 to anyone else)', async () => {
      const asLuis = as(luis);
      const seen = await asLuis('GET', `/api/v1/applications/${lumen.id}/verification`);
      expect(seen.status).toBe(404);
      expect(seen.body.code).toBe(ErrorCode.UNKNOWN_APPLICATION);
      const asked = await asLuis('POST', `/api/v1/applications/${lumen.id}/verification`, REQUEST);
      expect(asked.status).toBe(404);
      // Outside the beta, the portal's gate.
      const outsider = await createUser();
      const outside = await as(outsider)('GET', `/api/v1/applications/${lumen.id}/verification`);
      expect(outside.status).toBe(403);
      expect(outside.body.code).toBe(ErrorCode.NOT_A_BOT_DEVELOPER);
    });

    it('says what’s missing (Q3) and refuses until it’s there (4110)', async () => {
      const state = await asAna<ApplicationVerification>(
        'GET',
        `/api/v1/applications/${lumen.id}/verification`,
      );
      expect(state.status).toBe(200);
      expect(state.body).toMatchObject({
        status: 'none',
        request: null,
        rejection: null,
        missing: ['email_verified', 'two_factor', 'description'],
        guildCount: 100,
      });
      const refused = await asAna('POST', `/api/v1/applications/${lumen.id}/verification`, REQUEST);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe(ErrorCode.APPLICATION_VERIFICATION_NOT_ELIGIBLE);
      expect(refused.body.details?.['missing']).toEqual([
        'email_verified',
        'two_factor',
        'description',
      ]);

      await db
        .update(schema.users)
        .set({ emailVerified: true, twoFactorEnabled: true })
        .where(eq(schema.users.id, BigInt(ana.id)));
      const stillNo = await asAna('POST', `/api/v1/applications/${lumen.id}/verification`, REQUEST);
      expect(stillNo.body.details?.['missing']).toEqual(['description']);
      // Nothing was written.
      const [row] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(lumen.id)))
        .limit(1);
      expect(row?.verificationStatus).toBe('none');
    });

    it('validates the request: https pages and a real reason per intent', async () => {
      const bad = [
        { ...REQUEST, privacyPolicyUrl: 'http://lumen.example/privacy' },
        { ...REQUEST, intents: { messageContent: 'short' } },
        { ...REQUEST, intents: { presences: 'x'.repeat(30) } },
        { ...REQUEST, identityDocument: 'x' },
      ];
      for (const body of bad) {
        const answer = await asAna('POST', `/api/v1/applications/${lumen.id}/verification`, body);
        expect(answer.status, JSON.stringify(body)).toBe(400);
        expect(answer.body.code).not.toBe(ErrorCode.APPLICATION_VERIFICATION_NOT_ELIGIBLE);
      }
    });

    it('asks once: pending, and 4111 while it waits', async () => {
      expect(
        (
          await asAna('PATCH', `/api/v1/applications/${lumen.id}`, {
            description: 'Rolls dice and keeps the score.',
          })
        ).status,
      ).toBe(200);
      const asked = await asAna<ApplicationVerification>(
        'POST',
        `/api/v1/applications/${lumen.id}/verification`,
        REQUEST,
      );
      expect(asked.status).toBe(201);
      expect(asked.body).toMatchObject({ status: 'pending', request: REQUEST, missing: [] });
      expect(asked.body.requestedAt).not.toBeNull();
      const again = await asAna('POST', `/api/v1/applications/${lumen.id}/verification`, REQUEST);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe(ErrorCode.APPLICATION_VERIFICATION_PENDING);
      const application = await asAna<Application>('GET', `/api/v1/applications/${lumen.id}`);
      expect(application.body.verificationStatus).toBe('pending');
    });
  });

  describe('deciding (the panel)', () => {
    it('only admins see the queue and decide', async () => {
      const asModerator = as(moderator, ADMIN);
      for (const [method, path, body] of [
        ['GET', '/api/admin/v1/application-verifications', undefined],
        ['POST', `/api/admin/v1/applications/${lumen.id}/verification/approve`, undefined],
        [
          'POST',
          `/api/admin/v1/applications/${lumen.id}/verification/reject`,
          { reason: 'privacy_policy' },
        ],
      ] as const) {
        const answer = await asModerator(method, path, body);
        expect(answer.status, path).toBe(403);
        expect(answer.body.code, path).toBe(ErrorCode.NOT_STAFF);
      }
      // Nor anyone outside the staff (the owner included).
      const owner = await as(ana, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/verification/approve`,
      );
      expect(owner.status).toBe(403);
    });

    it('the queue shows the request with its owner, servers and reasons', async () => {
      const queue = await as(admin, ADMIN)<AdminVerificationRequestPage>(
        'GET',
        '/api/admin/v1/application-verifications',
      );
      expect(queue.status).toBe(200);
      const item = queue.body.items.find((i) => i.application.id === lumen.id);
      expect(item).toMatchObject({
        application: { name: 'Lumen', description: 'Rolls dice and keeps the score.' },
        owner: { id: ana.id },
        guildCount: 100,
        request: REQUEST,
      });
      const page = await as(admin, ADMIN)<AdminApplication>(
        'GET',
        `/api/admin/v1/applications/${lumen.id}`,
      );
      expect(page.body.verification).toMatchObject({ status: 'pending', request: REQUEST });
      expect(page.body.guildCount).toBe(100);
    });

    it('rejecting: a reason of the list, the note, the bell and the log; then 4113', async () => {
      const asAdmin = as(admin, ADMIN);
      expect(
        (
          await asAdmin('POST', `/api/admin/v1/applications/${lumen.id}/verification/reject`, {
            reason: 'spam',
          })
        ).status,
      ).toBe(400);
      const rejected = await asAdmin<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/verification/reject`,
        { reason: 'privacy_policy', note: 'The privacy page answers 404.' },
      );
      expect(rejected.status).toBe(200);
      expect(rejected.body.verification).toMatchObject({
        status: 'rejected',
        rejection: {
          reason: 'privacy_policy',
          note: 'The privacy page answers 404.',
          by: { id: admin.id },
        },
      });
      const [bell] = await bellOf(ana.id);
      expect(bell?.data).toMatchObject({
        verification: {
          applicationId: lumen.id,
          application: 'Lumen',
          outcome: 'rejected',
          rejection: 'privacy_policy',
        },
        reason: 'The privacy page answers 404.',
      });
      const [log] = await staffLog(lumen.id);
      expect(log).toMatchObject({
        action: 'application_verification_reject',
        targetType: 'application',
        staffId: BigInt(admin.id),
      });
      expect(log?.details).toMatchObject({ reason: 'privacy_policy' });

      const twice = await asAdmin(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/verification/approve`,
      );
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe(ErrorCode.APPLICATION_VERIFICATION_DECIDED);

      // The owner reads why, and can ask again.
      const state = await asAna<ApplicationVerification>(
        'GET',
        `/api/v1/applications/${lumen.id}/verification`,
      );
      expect(state.body).toMatchObject({
        status: 'rejected',
        rejection: { reason: 'privacy_policy', note: 'The privacy page answers 404.' },
      });
      const again = await asAna('POST', `/api/v1/applications/${lumen.id}/verification`, REQUEST);
      expect(again.status).toBe(201);
    });

    it('approving: verified, its cap, its intent reviewed, the mark, the bell; then 4113 and 4112', async () => {
      const asAdmin = as(admin, ADMIN);
      const approved = await asAdmin<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/verification/approve`,
      );
      expect(approved.status).toBe(200);
      expect(approved.body).toMatchObject({
        verified: true,
        guildLimit: VERIFIED_BOT_GUILD_LIMIT,
        intents: { messageContent: true },
        verification: { status: 'verified', rejection: null },
      });
      expect(approved.body.flags & ApplicationFlag.GATEWAY_MESSAGE_CONTENT).not.toBe(0);
      expect(approved.body.flags & ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED).toBe(0);

      // The bot carries the mark in every copy of it: its badges, and Integrations' list.
      const [bot] = await db
        .select({ flags: schema.users.flags })
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(lumen.id)))
        .limit(1);
      expect((bot?.flags ?? 0n) & UserFlag.VERIFIED_BOT).toBe(UserFlag.VERIFIED_BOT);
      const bots = await asAna<{ bot: PublicUser }[]>('GET', `/api/v1/guilds/${first}/bots`);
      const listed = bots.body.find((b) => b.bot.id === lumen.id);
      expect(BigInt(listed?.bot.flags ?? '0') & UserFlag.VERIFIED_BOT).toBe(UserFlag.VERIFIED_BOT);

      const [bell] = await bellOf(ana.id);
      expect(bell?.data).toMatchObject({
        verification: { applicationId: lumen.id, outcome: 'approved' },
      });
      const [log] = await staffLog(lumen.id);
      expect(log?.action).toBe('application_verification_approve');

      const twice = await asAdmin(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/verification/reject`,
        { reason: 'rules' },
      );
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe(ErrorCode.APPLICATION_VERIFICATION_DECIDED);
      const askAgain = await asAna(
        'POST',
        `/api/v1/applications/${lumen.id}/verification`,
        REQUEST,
      );
      expect(askAgain.status).toBe(409);
      expect(askAgain.body.code).toBe(ErrorCode.APPLICATION_ALREADY_VERIFIED);
      // The queue doesn't show it any more.
      const queue = await asAdmin<AdminVerificationRequestPage>(
        'GET',
        '/api/admin/v1/application-verifications',
      );
      expect(queue.body.items.some((i) => i.application.id === lumen.id)).toBe(false);
    });

    it('verified, it goes into the 101st; at its own limit, 6132', async () => {
      expect((await install(second)).status).toBe(201);
      const third = (await asAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'Third' })).body
        .id;
      await db
        .update(schema.applications)
        .set({ guildLimit: 101 })
        .where(eq(schema.applications.id, BigInt(lumen.id)));
      const refused = await install(third);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe(ErrorCode.BOT_GUILD_LIMIT_REACHED);
      expect(refused.body.details?.['max']).toBe(101);
    });

    it('an unknown application is 404 to the staff', async () => {
      const unknown = await as(admin, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${generate().toString()}/verification/approve`,
      );
      expect(unknown.status).toBe(404);
    });
  });

  describe('reporting an application', () => {
    it('reports the bot’s application, with what it showed; the panel shows it', async () => {
      const reporter = await createUser();
      const asReporter = as(reporter);
      const report = await asReporter<MyReport>('POST', '/api/v1/reports', {
        targetType: 'application',
        applicationId: lumen.id,
        reason: 'spam',
        comment: 'It posts ads every minute.',
      });
      expect(report.status).toBe(201);
      expect(report.body.targetType).toBe('application');
      const [row] = await db
        .select()
        .from(schema.reports)
        .where(eq(schema.reports.id, BigInt(report.body.id)))
        .limit(1);
      expect(row?.targetUserId).toBe(BigInt(lumen.id));
      expect(row?.snapshot).toMatchObject({
        application: {
          id: lumen.id,
          name: 'Lumen',
          verified: true,
          ownerId: ana.id,
        },
        user: { username: lumen.bot.username },
      });

      const seen = await as(moderator, ADMIN)<AdminReport>(
        'GET',
        `/api/admin/v1/reports/${report.body.id}`,
      );
      expect(seen.status).toBe(200);
      expect(seen.body.targetType).toBe('application');
      expect(seen.body.target).toMatchObject({ id: lumen.id, bot: true });
      expect(seen.body.profileNow).toMatchObject({ username: lumen.bot.username });
    });

    it('not your own, nor one that doesn’t exist', async () => {
      const own = await asAna('POST', '/api/v1/reports', {
        targetType: 'application',
        applicationId: lumen.id,
        reason: 'spam',
      });
      expect(own.status).toBe(400);
      const unknown = await as(luis)('POST', '/api/v1/reports', {
        targetType: 'application',
        applicationId: generate().toString(),
        reason: 'spam',
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe(ErrorCode.UNKNOWN_APPLICATION);
    });
  });
});
